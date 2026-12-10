import {
  ThreadCostError,
  type ThreadCostDetail,
  type ThreadCostSummary,
} from "@t3tools/contracts/rpc";
import { type ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import { UsageDay } from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as UsageService from "../../usage/UsageService.ts";
import { mergeUsageCopies } from "../../usage/usageAggregation.ts";
import type { RateTable } from "../../usage/usagePricing.ts";
import {
  addTally,
  emptyTally,
  mainModel,
  makerMix,
  priceThreadOwn,
  tallyFlags,
  type CostRates,
  type CostTally,
  type ModelCost,
  type SessionRecords,
  type ThreadOwnCost,
} from "./threadCostPricing.ts";
import { keepUsageSince, sessionRecords, sessionsVersion } from "./usageSessionIndex.ts";

const MAX_DELEGATE_DEPTH = 8;
const MAX_CACHED_THREADS = 2_000;
const READ_CONCURRENCY = 4;
// A finished turn's requests are in its transcript by the time a client asks again.
const SCAN_REUSE_MS = 5_000;
const fromUsageRecords: SessionRecords = (sessionId) => sessionRecords(sessionId, mergeUsageCopies);

interface ThreadTotal {
  readonly title: string;
  readonly own: ThreadOwnCost;
  readonly delegates: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly sends: ThreadOwnCost["delegates"][number]["sends"];
    readonly model: string | null;
    readonly total: ThreadTotal;
  }>;
  readonly delegatesTally: CostTally;
  readonly tally: CostTally;
  readonly byModel: ReadonlyMap<string, ModelCost>;
}

/**
 * Each delegate's cost, charged to the run that last sent it work before the delegate's own run
 * began. Cost a delegate can't tie to one of its runs stays with its first send.
 */
function delegateUsdByRun(total: ThreadTotal): Map<RunId, number> {
  const byRun = new Map<RunId, number>();
  const charge = (runId: RunId, usd: number) => byRun.set(runId, (byRun.get(runId) ?? 0) + usd);
  for (const delegate of total.delegates) {
    const sends = delegate.sends.flatMap((send) =>
      send.runId === null ? [] : [{ runId: send.runId, atMs: send.atMs }],
    );
    const first = sends[0];
    if (first === undefined) continue;
    const nested = delegateUsdByRun(delegate.total);
    let charged = 0;
    for (const run of delegate.total.own.runs) {
      const usd = run.tally.usd + (nested.get(run.runId) ?? 0);
      charge((sends.findLast((send) => send.atMs <= run.requestedAtMs) ?? first).runId, usd);
      charged += usd;
    }
    const rest = delegate.total.tally.usd - charged;
    if (rest > 0) charge(first.runId, rest);
  }
  return byRun;
}

const nonEmpty = (value: string | null | undefined) =>
  value === null || value === undefined || value.trim().length === 0 ? null : value.trim();

// Priced own cost per thread, shared by every connection and reused until the thread or the
// price table changes. Module scope keeps it out of the server's layer graph.
const cache = new Map<ThreadId, { readonly key: string; readonly own: ThreadOwnCost }>();
const tableIds = new WeakMap<RateTable, number>();
let nextTableId = 0;

export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const usage = yield* UsageService.UsageService;

  const readFailed = () => new ThreadCostError({ detail: "Thread cost could not be read." });

  const readRates = usage.readCostRates.pipe(
    Effect.orElseSucceed((): CostRates => ({ rates: new Map(), overrides: new Map() })),
    Effect.map((rates) => {
      let id = tableIds.get(rates.rates);
      if (id === undefined) {
        id = nextTableId++;
        tableIds.set(rates.rates, id);
      }
      return {
        rates,
        key: `${id}:${JSON.stringify([[...rates.overrides], [...(rates.modelAliases ?? [])]])}`,
      };
    }),
  );

  // Reads the Usage page's latest requests into the session index, reusing a scan of the last few
  // seconds. Its window starts two months back, so a key shared by every caller changes monthly.
  const scanUsage = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const since = DateTime.startOf(DateTime.subtract(now, { months: 2 }), "month");
    keepUsageSince(DateTime.toEpochMillis(since));
    yield* usage.readSummary({
      sinceDay: UsageDay.make(DateTime.formatIsoDateUtc(since)),
      untilDay: UsageDay.make(DateTime.formatIsoDateUtc(now)),
      timeZone: "UTC",
      maxStaleMs: SCAN_REUSE_MS,
    });
  }).pipe(Effect.ignore);

  const ownCost = Effect.fn("ForkThreadCost.ownCost")(function* (
    threadId: ThreadId,
    rates: CostRates,
    ratesKey: string,
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    if (shell === null) return null;
    const key = `${DateTime.formatIso(shell.updatedAt)}|${ratesKey}`;
    const cached = cache.get(threadId);
    if (cached !== undefined && cached.key === `${key}|${sessionsVersion(cached.own.sessions)}`) {
      return { title: shell.title, own: cached.own };
    }
    const records = yield* threads.getThreadRecords(threadId, [
      "runs",
      "attempts",
      "providerTurns",
      "subagents",
    ]);
    const own = priceThreadOwn(records, rates, fromUsageRecords);
    cache.delete(threadId);
    cache.set(threadId, { key: `${key}|${sessionsVersion(own.sessions)}`, own });
    if (cache.size > MAX_CACHED_THREADS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return { title: shell.title, own };
  }, Effect.mapError(readFailed));

  const threadTotal: (
    threadId: ThreadId,
    rates: CostRates,
    ratesKey: string,
    visiting: ReadonlySet<ThreadId>,
  ) => Effect.Effect<ThreadTotal | null, ThreadCostError> = Effect.fn("ForkThreadCost.threadTotal")(
    function* (threadId, rates, ratesKey, visiting) {
      const loaded = yield* ownCost(threadId, rates, ratesKey);
      if (loaded === null) return null;
      const nextVisiting = new Set(visiting).add(threadId);
      const delegatesTally = emptyTally();
      const pending = loaded.own.delegates.filter(
        (delegate) => !nextVisiting.has(delegate.threadId),
      );
      if (visiting.size >= MAX_DELEGATE_DEPTH && pending.length > 0) {
        delegatesTally.missingAny = true;
      }
      const children = visiting.size >= MAX_DELEGATE_DEPTH ? [] : pending;
      const delegates = (yield* Effect.forEach(
        children,
        (delegate) =>
          threadTotal(delegate.threadId, rates, ratesKey, nextVisiting).pipe(
            Effect.map((total) =>
              total === null
                ? null
                : {
                    threadId: delegate.threadId,
                    sends: delegate.sends,
                    model: nonEmpty(delegate.model) ?? mainModel(total.own),
                    total,
                  },
            ),
          ),
        { concurrency: READ_CONCURRENCY },
      )).filter((delegate) => delegate !== null);

      const byModel = new Map<string, ModelCost>();
      const mergeModels = (source: ReadonlyMap<string, ModelCost>) => {
        for (const [model, cost] of source) {
          const entry = byModel.get(model) ?? { usd: 0, turns: 0, unpricedTurns: 0 };
          entry.usd += cost.usd;
          entry.turns += cost.turns;
          entry.unpricedTurns += cost.unpricedTurns;
          byModel.set(model, entry);
        }
      };
      mergeModels(loaded.own.byModel);
      for (const delegate of delegates) {
        addTally(delegatesTally, delegate.total.tally);
        mergeModels(delegate.total.byModel);
      }
      const tally = emptyTally();
      addTally(tally, loaded.own.tally);
      addTally(tally, delegatesTally);
      return { title: loaded.title, own: loaded.own, delegates, delegatesTally, tally, byModel };
    },
  );

  const summaries = Effect.fn("ForkThreadCost.summaries")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    yield* scanUsage;
    const { rates, key } = yield* readRates;
    const totals = yield* Effect.forEach(
      [...new Set(threadIds)],
      (threadId) =>
        threadTotal(threadId, rates, key, new Set()).pipe(
          Effect.map((total) => (total === null ? null : { threadId, total })),
        ),
      { concurrency: READ_CONCURRENCY },
    );
    return totals.flatMap((entry): ThreadCostSummary[] => {
      if (entry === null) return [];
      const { threadId, total } = entry;
      const main = mainModel(total.own);
      return [
        {
          threadId,
          ownUsd: total.own.tally.usd,
          delegatesUsd: total.delegatesTally.usd,
          ...tallyFlags(total.tally),
          ...(main === null || main.length === 0 ? {} : { mainModel: main }),
          modelCount: total.byModel.size,
          makerMix: makerMix(total.byModel),
        },
      ];
    });
  });

  const detail = Effect.fn("ForkThreadCost.detail")(function* (threadId: ThreadId) {
    yield* scanUsage;
    const { rates, key } = yield* readRates;
    const total = yield* threadTotal(threadId, rates, key, new Set());
    if (total === null) return yield* new ThreadCostError({ detail: "Thread not found." });
    const delegatesByRun = delegateUsdByRun(total);
    return {
      threadId,
      runs: total.own.runs.map((run) => {
        const { unpriced, partial } = tallyFlags(run.tally);
        return {
          runId: run.runId,
          usd: run.tally.usd,
          approximateUsd: 0,
          unpriced,
          partial,
          model: nonEmpty(run.model),
          delegatesUsd: delegatesByRun.get(run.runId) ?? 0,
        };
      }),
      byModel: [...total.byModel]
        .filter(([model]) => model.length > 0)
        .map(([model, cost]) => ({
          model,
          usd: cost.usd,
          turns: cost.turns,
          unpriced: cost.unpricedTurns === cost.turns,
          partial: cost.unpricedTurns > 0 && cost.unpricedTurns < cost.turns,
        }))
        .sort((a, b) => b.usd - a.usd),
      delegates: total.delegates.map((delegate) => ({
        threadId: delegate.threadId,
        title: delegate.total.title,
        usd: delegate.total.tally.usd,
        model: nonEmpty(delegate.model),
        ...tallyFlags(delegate.total.tally),
      })),
      ownUsd: total.own.tally.usd,
      delegatesUsd: total.delegatesTally.usd,
      ...tallyFlags(total.tally),
    } satisfies ThreadCostDetail;
  });

  return { summaries, detail };
});
