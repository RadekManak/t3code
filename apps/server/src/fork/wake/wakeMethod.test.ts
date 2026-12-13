import { MacAddress } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { magicPacket } from "./wakeMethod.ts";

const decodeMac = Schema.decodeSync(MacAddress);

describe("wake packet", () => {
  it("writes the sync bytes followed by sixteen copies of the MAC", () => {
    const mac = decodeMac("02:12:34:56:78:9a");
    expect(magicPacket(mac).toString("hex")).toBe("ff".repeat(6) + "02123456789a".repeat(16));
  });
});
