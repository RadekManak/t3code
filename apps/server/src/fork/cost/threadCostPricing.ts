import { modelMaker, normalizeModelId, type ModelMaker } from "@t3tools/contracts/rpc";
import {
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type TurnTokenUsage } from "@t3tools/contracts/providerRuntime";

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
}

const hasRate = (rates: CostRates, model: string) =>
  lookupRate(rates.overrides, model) !== null || lookupRate(rates.rates, model) !== null;

/** The id to price and group a turn under: the model itself, else a provider's rate model. */
function resolveRateModel(rates: CostRates, model: string): string {
  if (hasRate(rates, model)) return model;
  for (const map of rates.rateModels ?? []) {
    const mapped = map(model);
    if (mapped !== undefined && mapped !== model && hasRate(rates, mapped)) return mapped;
  }
  return model;
}

/** Priced or not, how much a set of turns cost and how far to trust the sum. */
export interface CostTally {
  usd: number;
  approximateUsd: number;
  pricedAny: boolean;
  missingAny: boolean;
  partialAny: boolean;
}

export const emptyTally = (): CostTally => ({
  usd: 0,
  approximateUsd: 0,
  pricedAny: false,
  missingAny: false,
  partialAny: false,
});

export function addTally(into: CostTally, from: CostTally): void {
  into.usd += from.usd;
  into.approximateUsd += from.approximateUsd;
  into.pricedAny ||= from.pricedAny;
  into.missingAny ||= from.missingAny;
  into.partialAny ||= from.partialAny;
}

export function tallyFlags(tally: CostTally) {
  return {
    unpriced: !tally.pricedAny && tally.missingAny,
    partial: tally.partialAny || (tally.pricedAny && tally.missingAny),
    approximate: tally.approximateUsd > 0,
  };
}

function priceTokens(
  rates: CostRates,
  model: string,
  tokens: {
    readonly uncached: number;
    readonly cached: number;
    readonly cacheCreation: number;
    readonly output: number;
    readonly reasoning: number;
  },
): number | null {
  const priced = priceUsage(
    rates.rates,
    {
      model,
      totals: {
        uncachedInputTokens: tokens.uncached,
        cachedInputTokens: tokens.cached,
        cacheCreationTokens: tokens.cacheCreation,
        outputTokens: tokens.output,
        reasoningTokens: tokens.reasoning,
      },
      speed: "standard",
      reportedCostUsd: null,
    },
    rates.overrides,
  );
  return priced.costSource === "unpriced" ? null : priced.costUsd;
}

/** A turn's API-equivalent price. Ledger usage beyond the main agent has no cache split. */
export function priceTurn(
  usage: TurnTokenUsage | undefined,
  model: string | null,
  rates: CostRates,
): CostTally {
  const tally = emptyTally();
  if (usage?.localCommand === true) return tally;
  if (usage === undefined || usage.usageStatus === "unavailable" || model === null) {
    tally.missingAny = true;
    return tally;
  }
  tally.partialAny = usage.usageStatus === "partial";
  const cached = usage.cachedInputTokens ?? 0;
  const cacheCreation = usage.cacheCreationTokens ?? 0;
  const main = priceTokens(rates, model, {
    uncached: Math.max(0, (usage.inputTokens ?? 0) - cached - cacheCreation),
    cached,
    cacheCreation,
    output: usage.outputTokens ?? 0,
    reasoning: usage.reasoningTokens ?? 0,
  });
  if (main === null) {
    tally.missingAny = true;
    return tally;
  }
  tally.pricedAny = true;
  tally.usd = main;
  const other = usage.otherUsage;
  if (other !== undefined && other.inputTokens + other.outputTokens > 0) {
    const approximate =
      priceTokens(rates, model, {
        uncached: other.inputTokens,
        cached: 0,
        cacheCreation: 0,
        output: other.outputTokens,
        reasoning: 0,
      }) ?? 0;
    tally.usd += approximate;
    tally.approximateUsd = approximate;
  }
  return tally;
}

export type CostRecords = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "providerTurns" | "subagents"
>;

export interface RunOwnCost {
  readonly runId: RunId;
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
  /** App-owned children this thread delegated to, with the run that started each. */
  readonly delegates: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly runId: RunId | null;
    readonly title: string | null;
    readonly model: string | null;
  }>;
}

function turnModel(turn: OrchestrationV2ProviderTurn): string | null {
  return turn.model ?? turn.turnTokenUsage?.models?.[0] ?? null;
}

const rateModelOrNull = (rates: CostRates, model: string | null) =>
  model === null ? null : resolveRateModel(rates, model);

/** Prices every provider turn of every run; delegated child threads are priced separately. */
export function priceThreadOwn(records: CostRecords, rates: CostRates): ThreadOwnCost {
  const attemptsByRun = new Map<RunId, Array<CostRecords["attempts"][number]>>();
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

  const byModel = new Map<string, ModelCost>();
  const addModel = (model: string | null, tally: CostTally) => {
    if (model === null) return;
    const key = normalizeModelId(model);
    const entry = byModel.get(key) ?? { usd: 0, turns: 0, unpricedTurns: 0 };
    entry.usd += tally.usd;
    entry.turns += 1;
    if (!tally.pricedAny) entry.unpricedTurns += 1;
    byModel.set(key, entry);
  };

  const total = emptyTally();
  const runs: RunOwnCost[] = [];
  for (const run of records.runs) {
    const tally = emptyTally();
    let runModel: string | null = null;
    const roots: Array<{ turn: OrchestrationV2ProviderTurn; model: string }> = [];
    const children: Array<{ turn: OrchestrationV2ProviderTurn; model: string | null }> = [];
    for (const attempt of attemptsByRun.get(run.id) ?? []) {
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
    for (const { turn, model } of roots) {
      const turnTally = priceTurn(turn.turnTokenUsage, model, rates);
      addTally(tally, turnTally);
      if (turn.turnTokenUsage?.localCommand === true) continue;
      addModel(model, turnTally);
      runModel = model;
    }
    // A root report with ledger usage already counts its native subagents.
    const rootCoversChildren = roots.some(({ turn }) => turn.turnTokenUsage?.otherUsage);
    if (!rootCoversChildren) {
      for (const { turn, model } of children) {
        if (turn.turnTokenUsage === undefined) continue;
        const turnTally = priceTurn(turn.turnTokenUsage, model, rates);
        addTally(tally, turnTally);
        addModel(model, turnTally);
      }
    }
    if (roots.length === 0 && run.status === "completed") {
      tally.missingAny = true;
    }
    addTally(total, tally);
    // Local commands and runs with no provider turn yet have nothing to price.
    if (tally.pricedAny || tally.missingAny) runs.push({ runId: run.id, tally, model: runModel });
  }

  const delegates = records.subagents.flatMap((subagent) =>
    subagent.origin === "app_owned" && subagent.childThreadId !== null
      ? [
          {
            threadId: subagent.childThreadId,
            runId: subagent.runId,
            title: subagent.title,
            model: subagent.executedModel ?? subagent.model,
          },
        ]
      : [],
  );
  return { runs, tally: total, byModel, delegates };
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
