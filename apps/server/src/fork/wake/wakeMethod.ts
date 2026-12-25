import * as NodeDgram from "node:dgram";
import {
  isWakeBroadcastAddress,
  type MacAddress,
  WakeError,
  type WakeTarget,
} from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export function magicPacket(mac: MacAddress): Buffer {
  const packet = Buffer.alloc(102, 0xff);
  const address = Buffer.from(mac.replaceAll(":", ""), "hex");
  for (let offset = 6; offset < packet.length; offset += 6) {
    address.copy(packet, offset);
  }
  return packet;
}

function sanitizeOutput(output: string): string {
  return output
    .slice(-2000)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(
      /\b(bearer\s+|[\w-]*(?:token|password|secret|api[_-]?key)\s*[:=]\s*)\S+/gi,
      "$1[redacted]",
    )
    .replace(/[^\p{L}\p{M}\p{N}\p{P}\p{Zs}\n]/gu, "")
    .trim()
    .slice(-500);
}

const WAKE_COMMAND_TIMEOUT = Duration.seconds(30);

export interface WakeMethodOutput {
  readonly output?: string;
}

const tail = <E>(chunks: Stream.Stream<Uint8Array, E>) =>
  Stream.runFold(
    chunks,
    () => Buffer.alloc(0),
    (kept, chunk) => Buffer.concat([kept, chunk]).subarray(-2000),
  ).pipe(Effect.map((buffer) => buffer.toString("utf8")));

// A shell reports a missing or unusable program through its exit code. On Windows, cmd.exe exits
// 9009 and PowerShell exits 1 with this error id, which is not translated.
const shellFailure = (code: number, stderr: string) =>
  code === 127 || code === 9009 || stderr.includes("CommandNotFoundException")
    ? ("not-found" as const)
    : code === 126
      ? ("permission" as const)
      : ("exit" as const);

const directoryOf = (program: string) => program.replace(/[/\\][^/\\]*$/, "") || "/";
const baseName = (program: string) => program.replace(/^.*[/\\]/, "");

function spawnError(error: unknown, program: string, path: string | undefined): WakeError {
  const tag = PlatformError.isPlatformError(error) ? error.reason._tag : undefined;
  const where =
    program.includes("/") || program.includes("\\")
      ? `looked in ${directoryOf(program)}`
      : `searched PATH=${path ?? ""}`;
  if (tag === "NotFound") {
    return new WakeError({
      reason: "command-failed",
      failure: "not-found",
      detail: `${baseName(program)}: no such file; ${where}`,
    });
  }
  if (tag === "PermissionDenied") {
    return new WakeError({
      reason: "command-failed",
      failure: "permission",
      detail: `${program}: permission denied`,
    });
  }
  return new WakeError({
    reason: "command-failed",
    failure: "spawn",
    detail: error instanceof Error ? error.message : String(error),
  });
}

export const sendWakeMethod = Effect.fn("EnvironmentWake.sendMethod")(function* (
  method: WakeTarget["method"],
) {
  if (method.type === "command") {
    const [executable, ...args] = method.argv;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const { PATH } = yield* HostProcess.Environment;
    const result = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(ChildProcess.make(executable, args, { shell: false }));
      const [stdout, stderr, code] = yield* Effect.all(
        [tail(child.stdout), tail(child.stderr), child.exitCode],
        { concurrency: "unbounded" },
      );
      return { stdout, stderr, code };
    }).pipe(
      Effect.mapError((error) => spawnError(error, executable, PATH)),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: WAKE_COMMAND_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new WakeError({
              reason: "command-failed",
              failure: "timeout",
              detail: `still running after ${Duration.format(WAKE_COMMAND_TIMEOUT)}; stopped`,
            }),
          ),
      }),
    );
    const output = sanitizeOutput(`${result.stdout}\n${result.stderr}`);
    if (result.code !== 0) {
      // Some tools report their failure on stdout only.
      const stderrTail = sanitizeOutput(result.stderr) || sanitizeOutput(result.stdout);
      const failure = shellFailure(result.code, result.stderr);
      const detail = stderrTail === "" ? `exit code ${result.code}` : stderrTail;
      return yield* new WakeError({
        reason: "command-failed",
        failure,
        exitCode: result.code,
        stderrTail,
        detail: failure === "not-found" ? `${detail}; searched PATH=${PATH ?? ""}` : detail,
      });
    }
    return output === "" ? {} : { output };
  }

  const broadcast = method.broadcast ?? "255.255.255.255";
  if (!isWakeBroadcastAddress(broadcast)) return yield* new WakeError({ reason: "send-failed" });
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => NodeDgram.createSocket("udp4")),
    (socket) =>
      Effect.callback<WakeMethodOutput, WakeError>((resume) => {
        const fail = () => resume(Effect.fail(new WakeError({ reason: "send-failed" })));
        socket.once("error", fail);
        socket.bind(0, () => {
          try {
            socket.setBroadcast(true);
          } catch {
            fail();
            return;
          }
          socket.send(magicPacket(method.mac), method.port ?? 9, broadcast, (error) =>
            error === null ? resume(Effect.succeed({})) : fail(),
          );
        });
      }),
    (socket) => Effect.sync(() => socket.close()),
  );
});
