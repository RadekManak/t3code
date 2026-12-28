import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";

const SCAN_TIMEOUT = "3 minutes";
/** Gitleaks reads one file on one core, so the text is spread over this many. */
const SCAN_FILES = 8;

export type GitleaksSecret = { readonly rule: string; readonly value: string };

/** `unavailable`: no verified scanner could run, so nothing was checked. */
export type GitleaksScan =
  | { readonly status: "scanned"; readonly secrets: ReadonlyArray<GitleaksSecret> }
  | { readonly status: "unavailable" };

export class Gitleaks extends Context.Service<
  Gitleaks,
  { readonly scan: (strings: ReadonlySet<string>) => Effect.Effect<GitleaksScan> }
>()("t3/fork/snapshot/Gitleaks") {}

const Report = Schema.Array(Schema.Struct({ RuleID: Schema.String, Secret: Schema.String }));
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Report));

/** `strings` in files of about equal length, each string whole in one of them. */
function scanFiles(strings: ReadonlySet<string>): ReadonlyArray<string> {
  const files = Array.from({ length: SCAN_FILES }, () => ({ length: 0, strings: [] as string[] }));
  for (const text of strings) {
    const shortest = files.reduce((a, b) => (b.length < a.length ? b : a));
    shortest.strings.push(text);
    shortest.length += text.length + 1;
  }
  return files.filter((file) => file.length > 0).map((file) => file.strings.join("\n"));
}

/** Each secret once and in a fixed order, which files scanned side by side do not report. */
const distinctSecrets = (secrets: ReadonlyArray<GitleaksSecret>) =>
  [...new Map(secrets.map((secret) => [`${secret.rule}\u0000${secret.value}`, secret]))]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([, secret]) => secret);

const make = Effect.fn("Gitleaks.make")(function* (input: {
  /** From `GitleaksBinary`. */
  readonly command: string | null;
  /** Holds the text while it is scanned; whoever made it deletes it. */
  readonly directory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;

  const scan = Effect.fn("Gitleaks.scan")(function* (strings: ReadonlySet<string>) {
    const { command } = input;
    if (command === null) return { status: "unavailable" } as const;
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const directory = yield* fs.makeTempDirectoryScoped({
          directory: input.directory,
          prefix: "scan-",
        });
        const report = path.join(directory, "report.json");
        const texts = path.join(directory, "texts");
        yield* fs.makeDirectory(texts);
        yield* Effect.forEach(
          scanFiles(strings),
          (text, index) => fs.writeFileString(path.join(texts, `strings-${index}.txt`), text),
          { concurrency: "unbounded", discard: true },
        );
        const output = yield* runner.run({
          command,
          args: [
            "dir",
            texts,
            "--no-banner",
            "--no-color",
            "--log-level",
            "error",
            "--exit-code",
            "0",
            "--max-decode-depth",
            "0",
            "--gitleaks-ignore-path",
            texts,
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
          secrets: distinctSecrets(
            findings.value.map((finding) => ({ rule: finding.RuleID, value: finding.Secret })),
          ),
        } as const;
      }),
    );
  });

  return Gitleaks.of({
    scan: Effect.fn("Gitleaks.scanSafely")((strings: ReadonlySet<string>) =>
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

export const layer = (input: { readonly command: string | null; readonly directory: string }) =>
  Layer.effect(Gitleaks, make(input)).pipe(Layer.provide(ProcessRunner.layer));
