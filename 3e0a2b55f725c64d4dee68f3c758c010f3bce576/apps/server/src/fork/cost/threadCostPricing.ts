import { modelMaker, normalizeModelId, type ModelMaker } from "@t3tools/contracts/rpc";
import {
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TurnTokenUsage } from "@t3tools/contracts/providerRuntime";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as DateTime from "effect/DateTime";

import {
  lookupRate,
  priceUsageWithCacheSavings,
  type PricedRecord,
  type RateTable,
} from "../../usage/usagePricing.ts";

// Upstream folded cache savings into priceUsageWithCacheSavings; the cost views show only the price.
function priceUsage(table: RateTable, record: PricedRecord, overrides?: RateTable) {
  const { cacheSavingsUsd: _savings, ...priced } = priceUsageWithCacheSavings(
    table,
    record,
    overrides,
  );
  return priced;
}

export interface CostRates {
  readonly rates: RateTable;
  readonly overrides: RateTable;
  /** Provider mappers the Usage page applies, such as Antigravity's effort-suffixed ids. */
  readonly rateModels?: ReadonlyArray<(model: string) => string | undefined>;
  /** Settings → Usage → Map to, resolved: an alias takes its target's price. */
  readonly modelAliases?: ReadonlyMap<string, string>;
  readonly providerRateModel?: (provider: UsageProviderKind, model: string) => string | undefined;
}

/** A provider session's requests from the Usage page's scans, or none when it has not read them. */
export type SessionRecords = (sessionId: string) => readonly UsageRecord[];

// Overrides match the exact id, as the Usage page prices them.
const hasRate = (rates: CostRates, model: string) =>
  rates.overrides.has(model.trim()) || lookupRate(rates.rates, model) !== null;

/**
 * The id to price and group a turn under: the model itself, else a provider's rate model, else
 * the id without its gateway prefix (OpenCode's `provider/model`, which Usage records drop).
 */
function resolveRateModel(rates: CostRates, model: string): string {
  if (hasRate(rates, model)) return model;
  for (const map of rates.rateModels ?? []) {
    const mapped = map(model);
    if (mapped !== undefined && mapped !== model && hasRate(rates, mapped)) return mapped;
  }
  const slash = model.indexOf("/");
  if (slash > 0 && hasRate(rates, model.slice(slash + 1))) return model.slice(slash + 1);
  return model;
}

/** Priced or not, how much a set of turns cost and how far to trust the sum. */
export interface CostTally {
  usd: number;
  pricedAny: boolean;
  missingAny: boolean;
  partialAny: boolean;
}

export const emptyTally = (): CostTally => ({
  usd: 0,
  pricedAny: false,
  missingAny: false,
  partialAny: false,
});

export function addTally(into: CostTally, from: CostTally): void {
  into.usd += from.usd;
  into.pricedAny ||= from.pricedAny;
  into.missingAny ||= from.missingAny;
  into.partialAny ||= from.partialAny;
}

export function tallyFlags(tally: CostTally) {
  return {
    unpriced: !tally.pricedAny && tally.missingAny,
    partial: tally.partialAny || (tally.pricedAny && tally.missingAny),
    approximate: false,
  };
}

/** One request as the Usage page prices it: an alias takes its target's rate. */
function priceRequest(
  rates: CostRates,
  record: UsageRecord,
): { readonly model: string; readonly usd: number | null } {
  const alias = rates.modelAliases?.get(record.model);
  let priced: UsageRecord = record;
  if (alias !== undefined) {
    const { rateModel: _rateModel, ...rest } = record;
    const rateModel =
      lookupRate(rates.rates, alias) === null
        ? rates.providerRateModel?.(record.provider, alias)
        : undefined;
    priced =
      rateModel === undefined ? { ...rest, model: alias } : { ...rest, model: alias, rateModel };
  }
  const cost = priceUsage(rates.rates, priced, rates.overrides);
  return {
    model: priced.rateModel ?? priced.model,
    usd: cost.costSource === "unpriced" ? null : cost.costUsd,
  };
}

/**
 * A turn's price from its own token report, for runs the Usage page has no requests for. The
 * report sums every request, so a long-context price tier is picked from the context size at the
 * turn's end; with no context size the turn takes the base rate.
 */
export function priceTurn(
  usage: TurnTokenUsage | undefined,
  model: string | null,
  rates: CostRates,
  contextTokens?: number,
): CostTally {
  const tally = emptyTally();
  if (usage?.localCommand === true) return tally;
  if (usage === undefined || usage.usageStatus === "unavailable" || model === null) {
    tally.missingAny = true;
    return tally;
  }
  const cached = usage.cachedInputTokens ?? 0;
  const cacheCreation = usage.cacheCreationTokens ?? 0;
  const input = usage.inputTokens ?? 0;
  const modelCalls =
    contextTokens !== undefined && contextTokens > 0
      ? Math.max(1, Math.round(input / contextTokens))
      : Number.MAX_SAFE_INTEGER;
  const priced = priceUsage(
    rates.rates,
    {
      model,
      totals: {
        uncachedInputTokens: Math.max(0, input - cached - cacheCreation),
        cachedInputTokens: cached,
        cacheCreationTokens: cacheCreation,
        outputTokens: usage.outputTokens ?? 0,
        reasoningTokens: usage.reasoningTokens ?? 0,
      },
      speed: "standard",
      reportedCostUsd: null,
      modelCalls,
    },
    rates.overrides,
  );
  if (priced.costSource === "unpriced") {
    tally.missingAny = true;
    return tally;
  }
  tally.pricedAny = true;
  tally.usd = priced.costUsd;
  // Subagent and background requests arrive only as one total without a cache split or model,
  // so the turn is a lower bound rather than a guess.
  const other = usage.otherUsage;
  tally.partialAny =
    usage.usageStatus === "partial" ||
    (other !== undefined && other.inputTokens + other.outputTokens > 0);
  return tally;
}

export type CostRecords = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "providerTurns" | "subagents"
>;

export interface RunOwnCost {
  readonly runId: RunId;
  readonly requestedAtMs: number;
  readonly tally: CostTally;
  readonly model: string | null;
}

export interface ModelCost {
  usd: number;
  turns: number;
  unpricedTurns: number;
}

export interface ThreadOwnCost {
  readonly runs: ReadonlyArray<RunOwnCost>;
  readonly tally: CostTally;
  readonly byModel: ReadonlyMap<string, ModelCost>;
  /**
   * App-owned children, one per child thread. A follow-up to a child adds another send from the
   * run that sent it, so the child's later runs can be charged to that run.
   */
  readonly delegates: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly sends: ReadonlyArray<{ readonly runId: RunId | null; readonly atMs: number }>;
    readonly title: string | null;
    readonly model: string | null;
  }>;
  /** Provider sessions priced from Usage records, so a cache can tell when they gain requests. */
  readonly sessions: ReadonlyArray<string>;
}

function turnModel(turn: OrchestrationV2ProviderTurn): string | null {
  return turn.model ?? turn.turnTokenUsage?.models?.[0] ?? null;
}

const rateModelOrNull = (rates: CostRates, model: string | null) =>
  model === null ? null : resolveRateModel(rates, model);

const epochMs = (value: DateTime.Utc | string | null | undefined) =>
  value === null || value === undefined
    ? null
    : typeof value === "string"
      ? Date.parse(value)
      : DateTime.toEpochMillis(value);

type Attempt = CostRecords["attempts"][number];

/**
 * Hands each session request to the attempt that was running when it was made: the last one
 * started before it. A session can span runs, and its subagents write into the same session.
 */
function requestsByAttempt(
  attempts: ReadonlyArray<Attempt>,
  sessionRecords: SessionRecords,
): Map<string, UsageRecord[]> {
  const bySession = new Map<string, Array<{ readonly id: string; readonly startMs: number }>>();
  for (const attempt of attempts) {
    const session = attempt.nativeThreadId;
    if (session === undefined || session.length === 0) continue;
    const list = bySession.get(session) ?? [];
    list.push({ id: attempt.id, startMs: epochMs(attempt.startedAt) ?? Number.POSITIVE_INFINITY });
    bySession.set(session, list);
  }
  const byAttempt = new Map<string, UsageRecord[]>();
  for (const [session, list] of bySession) {
    list.sort((a, b) => a.startMs - b.startMs);
    for (const record of sessionRecords(session)) {
      const owner = list.findLast((attempt) => attempt.startMs <= record.timestampMs) ?? list[0]!;
      const requests = byAttempt.get(owner.id) ?? [];
      requests.push(record);
      byAttempt.set(owner.id, requests);
    }
  }
  return byAttempt;
}

/**
 * Prices every run of a thread from the Usage page's requests for its provider sessions, which
 * include native subagents. A run with none falls back to its turns' token reports. Delegated
 * child threads are priced separately.
 */
export function priceThreadOwn(
  records: CostRecords,
  rates: CostRates,
  sessionRecords: SessionRecords = () => [],
): ThreadOwnCost {
  const attemptsByRun = new Map<RunId, Attempt[]>();
  for (const attempt of records.attempts) {
    const list = attemptsByRun.get(attempt.runId) ?? [];
    list.push(attempt);
    attemptsByRun.set(attempt.runId, list);
  }
  const turnsByAttempt = new Map<string, OrchestrationV2ProviderTurn[]>();
  for (const turn of records.providerTurns) {
    if (turn.runAttemptId === null) continue;
    const list = turnsByAttempt.get(turn.runAttemptId) ?? [];
    list.push(turn);
    turnsByAttempt.set(turn.runAttemptId, list);
  }
  const nativeChildModel = new Map<string, string>();
  for (const subagent of records.subagents) {
    const model = subagent.executedModel ?? subagent.model;
    if (subagent.providerThreadId !== null && model !== null) {
      nativeChildModel.set(subagent.providerThreadId, model);
    }
  }
  const requests = requestsByAttempt(records.attempts, sessionRecords);

  const byModel = new Map<string, ModelCost>();
  const addModels = (models: ReadonlyMap<string, CostTally>) => {
    for (const [model, tally] of models) {
      const key = normalizeModelId(model);
      const entry = byModel.get(key) ?? { usd: 0, turns: 0, unpricedTurns: 0 };
      entry.usd += tally.usd;
      entry.turns += 1;
      if (!tally.pricedAny) entry.unpricedTurns += 1;
      byModel.set(key, entry);
    }
  };

  const total = emptyTally();
  const runs: RunOwnCost[] = [];
  for (const run of records.runs) {
    const tally = emptyTally();
    const runModels = new Map<string, CostTally>();
    const addToModel = (model: string | null, cost: CostTally) => {
      if (model === null) return;
      const entry = runModels.get(model) ?? emptyTally();
      addTally(entry, cost);
      runModels.set(model, entry);
    };
    let runModel: string | null = null;
    const roots: Array<{ turn: OrchestrationV2ProviderTurn; model: string }> = [];
    const children: Array<{ turn: OrchestrationV2ProviderTurn; model: string | null }> = [];
    const runRequests: UsageRecord[] = [];
    for (const attempt of attemptsByRun.get(run.id) ?? []) {
      runRequests.push(...(requests.get(attempt.id) ?? []));
      for (const turn of turnsByAttempt.get(attempt.id) ?? []) {
        if (turn.providerThreadId === attempt.providerThreadId) {
          roots.push({
            turn,
            model: resolveRateModel(rates, turnModel(turn) ?? run.modelSelection.model),
          });
        } else {
          children.push({
            turn,
            model: rateModelOrNull(
              rates,
              turnModel(turn) ?? nativeChildModel.get(turn.providerThreadId) ?? null,
            ),
          });
        }
      }
    }
    roots.sort((a, b) => a.turn.ordinal - b.turn.ordinal);
    const reported = roots.filter(({ turn }) => turn.turnTokenUsage?.localCommand !== true);
    runModel = reported.at(-1)?.model ?? null;

    // A provider's records can stop early, such as transcripts written while its Usage access
    // was off; requests that add up to less than the turns reported fall back to the reports.
    const recordedInput = runRequests.reduce(
      (sum, { totals }) =>
        sum + totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens,
      0,
    );
    const reportedInput = reported.reduce(
      (sum, { turn }) => sum + (turn.turnTokenUsage?.inputTokens ?? 0),
      0,
    );
    if (runRequests.length > 0 && recordedInput >= reportedInput * 0.95) {
      for (const record of runRequests) {
        const { model, usd } = priceRequest(rates, record);
        const cost = emptyTally();
        if (usd === null) cost.missingAny = true;
        else {
          cost.usd = usd;
          cost.pricedAny = true;
        }
        addTally(tally, cost);
        addToModel(model, cost);
      }
      if (runModel === null) {
        runModel = [...runModels].toSorted((a, b) => b[1].usd - a[1].usd)[0]?.[0] ?? null;
      }
    } else {
      for (const { turn, model } of reported) {
        const cost = priceTurn(turn.turnTokenUsage, model, rates, turn.tokenUsage?.usedTokens);
        addTally(tally, cost);
        addToModel(model, cost);
      }
      for (const { turn, model } of children) {
        if (turn.turnTokenUsage === undefined) continue;
        const cost = priceTurn(turn.turnTokenUsage, model, rates, turn.tokenUsage?.usedTokens);
        addTally(tally, cost);
        addToModel(model, cost);
      }
      if (roots.length === 0 && run.status === "completed") tally.missingAny = true;
    }
    addModels(runModels);
    addTally(total, tally);
    // Local commands and runs with no provider turn yet have nothing to price.
    if (tally.pricedAny || tally.missingAny) {
      runs.push({
        runId: run.id,
        requestedAtMs: epochMs(run.requestedAt) ?? 0,
        tally,
        model: runModel,
      });
    }
  }

  const delegatesByThread = new Map<
    ThreadId,
    Omit<ThreadOwnCost["delegates"][number], "sends"> & {
      sends: Array<ThreadOwnCost["delegates"][number]["sends"][number]>;
    }
  >();
  for (const subagent of records.subagents) {
    if (subagent.origin !== "app_owned" || subagent.childThreadId === null) continue;
    const delegate = delegatesByThread.get(subagent.childThreadId) ?? {
      threadId: subagent.childThreadId,
      sends: [],
      title: subagent.title,
      model: subagent.executedModel ?? subagent.model,
    };
    delegate.sends.push({
      runId: subagent.runId,
      atMs: epochMs(subagent.startedAt) ?? epochMs(subagent.updatedAt) ?? 0,
    });
    delegatesByThread.set(subagent.childThreadId, delegate);
  }
  const delegates = [...delegatesByThread.values()];
  for (const delegate of delegates) delegate.sends.sort((a, b) => a.atMs - b.atMs);
  const sessions = [
    ...new Set(records.attempts.flatMap((attempt) => attempt.nativeThreadId ?? [])),
  ];
  return { runs, tally: total, byModel, delegates, sessions };
}

/** The model with the largest priced share, else the one used most recently. */
export function mainModel(own: ThreadOwnCost): string | null {
  let best: { model: string; usd: number } | null = null;
  for (const [model, cost] of own.byModel) {
    if (best === null || cost.usd > best.usd) best = { model, usd: cost.usd };
  }
  if (best !== null && best.usd > 0) return best.model;
  const latest = own.runs.findLast((run) => run.model !== null)?.model;
  return latest === undefined || latest === null ? (best?.model ?? null) : normalizeModelId(latest);
}

export function makerMix(
  byModel: Iterable<readonly [string, ModelCost]>,
): Array<{ maker: ModelMaker; usd: number }> {
  const mix = new Map<ModelMaker, number>();
  for (const [model, cost] of byModel) {
    const maker = modelMaker(model);
    mix.set(maker, (mix.get(maker) ?? 0) + cost.usd);
  }
  return [...mix].map(([maker, usd]) => ({ maker, usd })).sort((a, b) => b.usd - a.usd);
}
