import { describe, expect, it } from "@effect/vitest";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

import { createOverrideRateTable } from "../../usage/usagePricing.ts";
import { priceThreadOwn, priceTurn, tallyFlags, type CostRecords } from "./threadCostPricing.ts";

const rates = {
  rates: new Map(),
  overrides: createOverrideRateTable({
    m: {
      inputCostPerMillionTokens: 1,
      outputCostPerMillionTokens: 2,
      cacheReadCostPerMillionTokens: 0.1,
      cacheWriteCostPerMillionTokens: 1.25,
    },
  }),
};

const usage = (
  inputTokens: number,
  outputTokens: number,
  extra: Pick<TurnTokenUsage, "cachedInputTokens" | "cacheCreationTokens" | "otherUsage"> = {},
): TurnTokenUsage => ({
  usageScope: "main_agent",
  hasSubagents: false,
  usageStatus: "complete",
  inputTokens,
  outputTokens,
  ...extra,
});

// Fixtures carry only the fields pricing reads.
const records = (turns: ReadonlyArray<object>) =>
  ({
    runs: [{ id: "r1", status: "completed", modelSelection: { model: "m" } }],
    attempts: [{ id: "a1", runId: "r1", providerThreadId: "root" }],
    providerTurns: turns.map((turn, ordinal) => ({ runAttemptId: "a1", ordinal, ...turn })),
    subagents: [],
  }) as unknown as CostRecords;

describe("threadCostPricing", () => {
  it("prices input tokens net of cache reads and writes", () => {
    const tally = priceTurn(
      usage(1_000_000, 100_000, { cachedInputTokens: 400_000, cacheCreationTokens: 100_000 }),
      "m",
      rates,
    );
    expect(tally.usd).toBeCloseTo(0.5 + 0.04 + 0.125 + 0.2);
  });

  it("counts native child turns only when the root report does not already include them", () => {
    const child = { providerThreadId: "child", model: "m", turnTokenUsage: usage(1_000_000, 0) };
    const root = { providerThreadId: "root", model: "m", turnTokenUsage: usage(1_000_000, 0) };
    expect(priceThreadOwn(records([root, child]), rates).tally.usd).toBeCloseTo(2);

    const rootWithLedger = {
      ...root,
      turnTokenUsage: usage(1_000_000, 0, {
        otherUsage: { inputTokens: 1_000_000, outputTokens: 0 },
      }),
    };
    const own = priceThreadOwn(records([rootWithLedger, child]), rates);
    expect(own.tally.usd).toBeCloseTo(2);
    expect(tallyFlags(own.tally)).toEqual({ unpriced: false, partial: false, approximate: true });
  });

  it("flags a run with an unpriced model as partial rather than free", () => {
    const own = priceThreadOwn(
      records([
        { providerThreadId: "root", model: "m", turnTokenUsage: usage(1_000_000, 0) },
        { providerThreadId: "root", model: "unknown", turnTokenUsage: usage(1_000_000, 0) },
      ]),
      rates,
    );
    expect(own.tally.usd).toBeCloseTo(1);
    expect(tallyFlags(own.tally).partial).toBe(true);
  });

  it("prices an effort-suffixed id through the provider's rate model", () => {
    const own = priceThreadOwn(
      records([{ providerThreadId: "root", model: "m-high", turnTokenUsage: usage(1_000_000, 0) }]),
      { ...rates, rateModels: [(model) => model.replace(/-high$/, "")] },
    );
    expect(own.tally.usd).toBeCloseTo(1);
    expect([...own.byModel.keys()]).toEqual(["m"]);
  });

  it("leaves local-command runs out instead of listing them as free", () => {
    const local = {
      providerThreadId: "root",
      turnTokenUsage: { ...usage(0, 0), localCommand: true },
    };
    expect(priceThreadOwn(records([local]), rates).runs).toEqual([]);
  });
});
