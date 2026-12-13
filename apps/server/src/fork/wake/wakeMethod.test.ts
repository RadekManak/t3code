import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { MacAddress, wakeCommandArgv } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { magicPacket, sendWakeMethod } from "./wakeMethod.ts";

const decodeMac = Schema.decodeSync(MacAddress);

describe("wake packet", () => {
  it("writes the sync bytes followed by sixteen copies of the MAC", () => {
    const mac = decodeMac("02:12:34:56:78:9a");
    expect(magicPacket(mac).toString("hex")).toBe("ff".repeat(6) + "02123456789a".repeat(16));
  });
});

const run = (argv: readonly string[]) =>
  sendWakeMethod({ type: "command", argv: argv as [string, ...string[]] }).pipe(
    Effect.flip,
    Effect.provide(NodeServices.layer),
  );

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("wake command", () => {
  it.effect("tells a missing program, a refused one, a failing one and a hang apart", () =>
    Effect.gen(function* () {
      const missing = yield* run(["/nonexistent-wake-dir/wake"]);
      expect(missing).toMatchObject({ failure: "not-found" });
      expect(missing.detail).toContain("/nonexistent-wake-dir");

      const notOnPath = yield* run(wakeCommandArgv("no-such-wake-program-xyz", "linux"));
      expect(notOnPath).toMatchObject({ failure: "not-found", exitCode: 127 });
      expect(notOnPath.stderrTail).toContain("no-such-wake-program-xyz");
      expect(notOnPath.detail).toContain("searched PATH=");

      const refused = yield* run(["/bin/sh", "-c", "/dev/null"]);
      expect(refused).toMatchObject({ failure: "permission", exitCode: 126 });

      const failing = yield* run(wakeCommandArgv("echo router said no >&2; exit 3", "linux"));
      expect(failing).toMatchObject({ failure: "exit", exitCode: 3, stderrTail: "router said no" });

      const quiet = yield* run(wakeCommandArgv("echo no route; exit 2", "linux"));
      expect(quiet).toMatchObject({ failure: "exit", exitCode: 2, stderrTail: "no route" });

      const hanging = yield* Effect.forkChild(run(["/bin/sh", "-c", "sleep 60"]));
      yield* Effect.yieldNow;
      yield* TestClock.adjust("31 seconds");
      expect(yield* Fiber.join(hanging)).toMatchObject({ failure: "timeout" });
    }),
  );
});
