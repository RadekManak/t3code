import * as NodeDgram from "node:dgram";
import {
  isWakeBroadcastAddress,
  type MacAddress,
  WakeError,
  type WakeTarget,
} from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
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

function sanitizeStderr(stderr: string, argv: readonly string[]): string {
  let safe = stderr.slice(-2000).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  for (const arg of argv) {
    if (arg.length > 3) safe = safe.replaceAll(arg, "[redacted]");
  }
  return safe
    .replace(
      /\b(bearer\s+|[\w-]*(?:token|password|secret|api[_-]?key)\s*[:=]\s*)\S+/gi,
      "$1[redacted]",
    )
    .replace(/[^\p{L}\p{M}\p{N}\p{P}\p{Zs}\n]/gu, "")
    .trim()
    .slice(-500);
}

export const sendWakeMethod = Effect.fn("EnvironmentWake.sendMethod")(function* (
  method: WakeTarget["method"],
) {
  if (method.type === "command") {
    const [executable, ...args] = method.argv;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const result = yield* Effect.gen(function* () {
      const child = yield* spawner.spawn(ChildProcess.make(executable, args, { shell: false }));
      const [, stderr, code] = yield* Effect.all(
        [
          Stream.runDrain(child.stdout),
          Stream.runFold(
            child.stderr,
            () => Buffer.alloc(0),
            (tail, chunk) => Buffer.concat([tail, chunk]).subarray(-2000),
          ),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { stderr: stderr.toString("utf8"), code };
    }).pipe(Effect.scoped, Effect.timeout("30 seconds"), Effect.option);
    if (result._tag === "None") return yield* new WakeError({ reason: "command-failed" });
    if (result.value.code !== 0) {
      return yield* new WakeError({
        reason: "command-failed",
        exitCode: result.value.code,
        stderrTail: sanitizeStderr(result.value.stderr, method.argv),
      });
    }
    return;
  }

  const broadcast = method.broadcast ?? "255.255.255.255";
  if (!isWakeBroadcastAddress(broadcast)) return yield* new WakeError({ reason: "send-failed" });
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => NodeDgram.createSocket("udp4")),
    (socket) =>
      Effect.callback<void, WakeError>((resume) => {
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
            error === null ? resume(Effect.void) : fail(),
          );
        });
      }),
    (socket) => Effect.sync(() => socket.close()),
  );
});
