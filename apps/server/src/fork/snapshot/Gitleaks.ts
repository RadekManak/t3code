import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../../config.ts";
import * as ProcessRunner from "../../processRunner.ts";

/**
 * A `gitleaks` on PATH is used as it is; otherwise this release is downloaded into the fork's
 * `bin/` and run only after its archive matches the SHA-256 pinned below. To upgrade, copy the
 * hashes from the release's `gitleaks_<version>_checksums.txt`.
 */
const GITLEAKS_VERSION = "8.30.1";

/** Asset name and SHA-256 by `<os>_<arch>`, from the v8.30.1 release's checksums file. */
const GITLEAKS_ARCHIVES = {
  linux_x64: {
    asset: "gitleaks_8.30.1_linux_x64.tar.gz",
    sha256: "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
  },
  linux_arm64: {
    asset: "gitleaks_8.30.1_linux_arm64.tar.gz",
    sha256: "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
  },
  darwin_x64: {
    asset: "gitleaks_8.30.1_darwin_x64.tar.gz",
    sha256: "dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709",
  },
  darwin_arm64: {
    asset: "gitleaks_8.30.1_darwin_arm64.tar.gz",
    sha256: "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
  },
  windows_x64: {
    asset: "gitleaks_8.30.1_windows_x64.zip",
    sha256: "d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e",
  },
  windows_arm64: {
    asset: "gitleaks_8.30.1_windows_arm64.zip",
    sha256: "b95f5e4f5c425cedca7ee203d9afd29597e692c4924a12ed42f970537c72cc0f",
  },
} as const;

const RELEASE_URL = `https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}`;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const SCAN_TIMEOUT = "3 minutes";

export type GitleaksSecret = { readonly rule: string; readonly value: string };

/** `unavailable`: no verified scanner could run, so nothing was checked. */
export type GitleaksScan =
  | { readonly status: "scanned"; readonly secrets: ReadonlyArray<GitleaksSecret> }
  | { readonly status: "unavailable" };

export class Gitleaks extends Context.Service<
  Gitleaks,
  { readonly scan: (strings: ReadonlyArray<string>) => Effect.Effect<GitleaksScan> }
>()("t3/fork/snapshot/Gitleaks") {}

const Report = Schema.Array(Schema.Struct({ RuleID: Schema.String, Secret: Schema.String }));
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Report));

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const runner = yield* ProcessRunner.ProcessRunner;
  const http = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const resolving = yield* Semaphore.make(1);
  const digest = yield* Digest.Digest;

  const binDir = path.join(config.baseDir, "fork", "bin");
  const managedPath = path.join(
    binDir,
    `gitleaks-${GITLEAKS_VERSION}${platform === "win32" ? ".exe" : ""}`,
  );
  const target = `${platform === "win32" ? "windows" : platform}_${architecture}`;
  const archive = Object.hasOwn(GITLEAKS_ARCHIVES, target)
    ? GITLEAKS_ARCHIVES[target as keyof typeof GITLEAKS_ARCHIVES]
    : undefined;

  const runs = (command: string) =>
    runner.run({ command, args: ["version"], timeout: "10 seconds" }).pipe(
      Effect.map((output) => output.code === 0),
      Effect.orElseSucceed(() => false),
    );

  const download = Effect.fn("Gitleaks.download")(function* (release: NonNullable<typeof archive>) {
    const response = yield* http.get(`${RELEASE_URL}/${release.asset}`);
    if (response.status !== 200) return false;
    const bytes = new Uint8Array(yield* response.arrayBuffer);
    // Nothing from the network is unpacked, let alone run, before it matches the pinned hash.
    if (
      bytes.byteLength > MAX_ARCHIVE_BYTES ||
      Hex.encode(yield* digest.digest(Digest.sha256, bytes)) !== release.sha256
    ) {
      yield* Effect.logWarning("Gitleaks download did not match its pinned checksum.");
      return false;
    }
    yield* fs.makeDirectory(binDir, { recursive: true });
    const staging = yield* fs.makeTempDirectory({ directory: binDir, prefix: "gitleaks-" });
    return yield* Effect.gen(function* () {
      const archivePath = path.join(staging, release.asset);
      yield* fs.writeFile(archivePath, bytes);
      const binary = platform === "win32" ? "gitleaks.exe" : "gitleaks";
      const extracted = yield* runner.run({
        command: "tar",
        args: ["-xf", archivePath, "-C", staging, binary],
        timeout: "60 seconds",
      });
      if (extracted.code !== 0) return false;
      yield* fs.chmod(path.join(staging, binary), 0o755);
      yield* fs.rename(path.join(staging, binary), managedPath);
      return true;
    }).pipe(
      Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
    );
  });

  // Resolved the first time a scan needs it; a failure is tried again by the next scan.
  let cachedCommand: string | null = null;
  const resolve = resolving.withPermits(1)(
    Effect.gen(function* () {
      if (cachedCommand !== null) return cachedCommand;
      if (yield* runs("gitleaks")) return (cachedCommand = "gitleaks");
      if (yield* fs.exists(managedPath).pipe(Effect.orElseSucceed(() => false))) {
        if (yield* runs(managedPath)) return (cachedCommand = managedPath);
      }
      if (archive === undefined) return null;
      if (!(yield* download(archive))) return null;
      return (yield* runs(managedPath)) ? (cachedCommand = managedPath) : null;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Gitleaks could not be provisioned.", { cause }).pipe(Effect.as(null)),
      ),
    ),
  );

  const scan = Effect.fn("Gitleaks.scan")(function* (strings: ReadonlyArray<string>) {
    const command = yield* resolve;
    if (command === null) return { status: "unavailable" } as const;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-snapshot-scan-" });
        const report = path.join(directory, "report.json");
        const input = path.join(directory, "scan");
        yield* fs.makeDirectory(input);
        yield* fs.writeFileString(path.join(input, "strings.txt"), strings.join("\n"));
        const output = yield* runner.run({
          command,
          args: [
            "dir",
            input,
            "--no-banner",
            "--no-color",
            "--log-level",
            "error",
            "--exit-code",
            "0",
            "--max-decode-depth",
            "0",
            "--gitleaks-ignore-path",
            input,
            "--report-format",
            "json",
            "--report-path",
            report,
          ],
          cwd: directory,
          timeout: SCAN_TIMEOUT,
        });
        if (output.code !== 0) return { status: "unavailable" } as const;
        const text = yield* fs.readFileString(report).pipe(Effect.orElseSucceed(() => "[]"));
        const findings = decodeReport(text);
        if (findings._tag === "None") return { status: "unavailable" } as const;
        return {
          status: "scanned",
          secrets: findings.value.map((finding) => ({
            rule: finding.RuleID,
            value: finding.Secret,
          })),
        } as const;
      }),
    );
  });

  return Gitleaks.of({
    scan: Effect.fn("Gitleaks.scanSafely")((strings: ReadonlyArray<string>) =>
      scan(strings).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Gitleaks scan failed.", { cause }).pipe(
            Effect.as({ status: "unavailable" } as const),
          ),
        ),
      ),
    ),
  });
});

export const layer = Layer.effect(Gitleaks, make).pipe(
  Layer.provide([ProcessRunner.layer, FetchHttpClient.layer]),
);
