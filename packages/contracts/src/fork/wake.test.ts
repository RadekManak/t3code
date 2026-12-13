import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  MacAddress,
  WAKE_RELAY_TEXT_LIMIT,
  WakeInfo,
  WakeRelayCommand,
  WakeTarget,
} from "./wake.ts";

describe("wake contracts", () => {
  it("normalizes either MAC separator and rejects malformed addresses", () => {
    const decode = Schema.decodeUnknownSync(MacAddress);
    expect(decode("AA-Bb-CC-DD-EE-FF")).toBe("aa:bb:cc:dd:ee:ff");
    expect(decode("AA:Bb:CC:DD:EE:FF")).toBe("aa:bb:cc:dd:ee:ff");
    expect(() => decode("aa:bb-cc:dd:ee:ff")).toThrow();
  });

  it("rejects unsafe packet destinations and malformed commands", () => {
    const input = {
      environmentId: "desktop",
      alsoWakes: [],
      method: { type: "magic-packet", mac: "aa:bb:cc:dd:ee:ff" },
    };
    const decode = Schema.decodeUnknownSync(WakeTarget);
    for (const broadcast of [
      "255.0.0.999",
      "8.8.8.8",
      "127.0.0.1",
      "0.0.0.0",
      "169.254.0.1",
      "224.0.0.1",
      "172.32.0.255",
    ]) {
      expect(() => decode({ ...input, method: { ...input.method, broadcast } })).toThrow();
    }
    for (const broadcast of ["255.255.255.255", "10.0.0.255", "172.31.0.255", "192.168.0.255"]) {
      expect(decode({ ...input, method: { ...input.method, broadcast } }).method).toMatchObject({
        broadcast,
      });
    }
    expect(() => decode({ ...input, method: { ...input.method, port: 65536 } })).toThrow();
    expect(() => decode({ ...input, method: { type: "command", argv: [] } })).toThrow();
  });

  it("accepts only user text dispatches with no linked or agent identity", () => {
    const command = {
      type: "message.dispatch",
      commandId: "command",
      threadId: "thread",
      messageId: "message",
      text: "Continue the task",
      attachments: [],
      createdBy: "user",
      creationSource: "mobile",
      dispatchMode: { type: "start_immediately" },
    };
    const decode = Schema.decodeUnknownSync(WakeRelayCommand);
    expect(decode(command)).toEqual(command);
    expect(() => decode({ ...command, creationSource: "mcp" })).toThrow();
    expect(() => decode({ ...command, senderThreadId: "sender" })).toThrow();
    expect(() => decode({ ...command, guestMessageId: "guest" })).toThrow();
    expect(() =>
      decode({
        ...command,
        context: {
          version: 1,
          records: [],
          guest: { guestMessageId: "guest", name: "Visitor", text: "Guest message" },
        },
      }),
    ).toThrow();
    expect(() => decode({ ...command, type: "thread.delete" })).toThrow();
    for (const fields of [
      { text: " /LoGoUt " },
      { text: "a".repeat(WAKE_RELAY_TEXT_LIMIT + 1) },
      { deliveryIntent: "restart" },
      { deliveryIntent: "steer" },
      { idleCompaction: "onReturn" },
      { restartContinuationOfRunId: "run" },
      { usageLimitContinuationOfRunId: "run" },
      { manualContinuationOfRunId: "run" },
      { steerFollowUpOfRunId: "run" },
      { steerFollowUpAfterRunOrdinal: 1 },
      { usageLimitRecoveryRequestId: "command" },
    ]) {
      expect(() => decode({ ...command, ...fields })).toThrow();
    }
  });

  it("bounds adapter discovery data from peers", () => {
    const decode = Schema.decodeUnknownSync(WakeInfo);
    const adapter = { name: "Ethernet", mac: "aa:bb:cc:dd:ee:ff" };
    expect(() => decode(Array.from({ length: 33 }, () => adapter))).toThrow();
    expect(() => decode([{ ...adapter, name: "a".repeat(257) }])).toThrow();
  });
});
