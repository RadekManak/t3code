import { describe, expect, it } from "@effect/vitest";
import type { TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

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
const records = (
  turns: ReadonlyArray<object>,
  runs: ReadonlyArray<{ id: string; startedAt: string }> = [{ id: "r1", startedAt: "" }],
) =>
  ({
    runs: runs.map(({ id }) => ({ id, status: "completed", modelSelection: { model: "m" } })),
    attempts: runs.map(({ id, startedAt }) => ({
      id: `a-${id}`,
      runId: id,
      providerThreadId: "root",
      nativeThreadId: "session",
      startedAt,
    })),
    providerTurns: turns.map((turn, ordinal) => ({ runAttemptId: "a-r1", ordinal, ...turn })),
    subagents: [],
  }) as unknown as CostRecords;

const request = (timestamp: string, model: string, uncached: number): UsageRecord => ({
  provider: "claude",
  timestampMs: Date.parse(timestamp),
  model,
  sessionId: "session",
  totals: {
    uncachedInputTokens: uncached,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  },
  reportedCostUsd: null,
  speed: "standard",
  dedupeKey: null,
});

describe("threadCostPricing", () => {
  it("prices input tokens net of cache reads and writes", () => {
    const tally = priceTurn(
      usage(1_000_000, 100_000, { cachedInputTokens: 400_000, cacheCreationTokens: 100_000 }),
      "m",
      rates,
    );
    expect(tally.usd).toBeCloseTo(0.5 + 0.04 + 0.125 + 0.2);
  });

  it("prices each run from the session requests made while it was the latest run", () => {
    const thread = records(
      [],
      [
        { id: "r1", startedAt: "2026-12-01T10:00:00Z" },
        { id: "r2", startedAt: "2026-12-01T11:00:00Z" },
      ],
    );
    const own = priceThreadOwn(thread, rates, () => [
      request("2026-12-01T10:05:00Z", "m", 1_000_000),
      request("2026-12-01T10:59:00Z", "m", 1_000_000),
      request("2026-12-01T11:01:00Z", "m", 3_000_000),
    ]);
    expect(own.runs.map((run) => run.tally.usd)).toEqual([2, 3]);
    expect(own.byModel.get("m")).toEqual({ usd: 5, turns: 2, unpricedTurns: 0 });
  });

  it("falls back to turn reports when the session requests stop short of them", () => {
    const thread = records([
      { providerThreadId: "root", model: "m", turnTokenUsage: usage(4_000_000, 0) },
    ]);
    const own = priceThreadOwn(thread, rates, () => [
      request("2026-12-01T10:05:00Z", "m", 1_000_000),
    ]);
    expect(own.tally.usd).toBeCloseTo(4);
  });

  it("marks a turn report with unsplit subagent usage as a lower bound instead of pricing it", () => {
    const own = priceThreadOwn(
      records([
        {
          providerThreadId: "root",
          model: "m",
          turnTokenUsage: usage(1_000_000, 0, {
            otherUsage: { inputTokens: 13_000_000, outputTokens: 0 },
          }),
        },
      ]),
      rates,
    );
    expect(own.tally.usd).toBeCloseTo(1);
    expect(tallyFlags(own.tally)).toEqual({ unpriced: false, partial: true, approximate: false });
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

  it("prices a provider-prefixed or effort-suffixed id through the id the price table knows", () => {
    const priced = (model: string, extra = {}) =>
      priceThreadOwn(
        records([{ providerThreadId: "root", model, turnTokenUsage: usage(1_000_000, 0) }]),
        { ...rates, ...extra },
      );
    expect(priced("gateway/m").tally.usd).toBeCloseTo(1);
    const suffixed = priced("m-high", {
      rateModels: [(model: string) => model.replace(/-high$/, "")],
    });
    expect(suffixed.tally.usd).toBeCloseTo(1);
    expect([...suffixed.byModel.keys()]).toEqual(["m"]);
  });

  it("leaves local-command runs out instead of listing them as free", () => {
    const local = {
      providerThreadId: "root",
      turnTokenUsage: { ...usage(0, 0), localCommand: true },
    };
    expect(priceThreadOwn(records([local]), rates).runs).toEqual([]);
  });

  it("lists a delegate once however many times its parent sent it work", () => {
    const delegation = (runId: string, startedAt: string) => ({
      origin: "app_owned",
      childThreadId: "child",
      runId,
      title: "Review",
      model: "m",
      startedAt,
    });
    const own = priceThreadOwn(
      {
        ...records([]),
        subagents: [
          delegation("r2", "2026-12-01T11:00:00Z"),
          delegation("r1", "2026-12-01T10:00:00Z"),
        ],
      } as unknown as CostRecords,
      rates,
    );
    expect(own.delegates).toEqual([
      {
        threadId: "child",
        title: "Review",
        model: "m",
        sends: [
          { runId: "r1", atMs: Date.parse("2026-12-01T10:00:00Z") },
          { runId: "r2", atMs: Date.parse("2026-12-01T11:00:00Z") },
        ],
      },
    ]);
  });
});
