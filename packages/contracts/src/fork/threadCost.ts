import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "../auth.ts";
import { NonNegativeInt, RunId, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";

export const FORK_THREAD_COST_METHODS = {
  summaries: "forkThreadCost.summaries",
  detail: "forkThreadCost.detail",
} as const;

export const ModelMaker = Schema.Literals(["anthropic", "google", "openai", "other"]);
export type ModelMaker = typeof ModelMaker.Type;

/** One id for a model however a provider spells it: no vendor prefix, date stamp, or context tag. */
export function normalizeModelId(id: string): string {
  return id
    .trim()
    .toLowerCase()
    .replace(/\[[^\]]*\]$/u, "")
    .replace(/^(?:[a-z0-9.-]+\/)+/u, "")
    .replace(/-\d{8}$/u, "");
}

export function modelMaker(id: string): ModelMaker {
  const model = normalizeModelId(id);
  if (model.startsWith("claude")) return "anthropic";
  if (model.startsWith("gemini")) return "google";
  if (/^(?:gpt|o\d|codex)/u.test(model)) return "openai";
  return "other";
}

/** Dollar amounts are API-equivalent estimates from the server's model price table. */
const CostFlags = {
  /** No turn had a price: the model is missing from the table or usage was not reported. */
  unpriced: Schema.Boolean,
  /** Some turns are missing or reported partial usage, so the total is a lower bound. */
  partial: Schema.Boolean,
  /** Part of the total was priced without a cache split, such as native subagent usage. */
  approximate: Schema.Boolean,
};

export const ThreadCostSummary = Schema.Struct({
  threadId: ThreadId,
  ownUsd: Schema.Number,
  delegatesUsd: Schema.Number,
  ...CostFlags,
  /** The model with the largest priced share, or the most recent one when nothing is priced. */
  mainModel: Schema.optionalKey(TrimmedNonEmptyString),
  modelCount: NonNegativeInt,
  makerMix: Schema.Array(Schema.Struct({ maker: ModelMaker, usd: Schema.Number })),
});
export type ThreadCostSummary = typeof ThreadCostSummary.Type;

export const ThreadCostRun = Schema.Struct({
  runId: RunId,
  usd: Schema.Number,
  /** The part of `usd` priced from usage without a cache split. */
  approximateUsd: Schema.Number,
  unpriced: Schema.Boolean,
  partial: Schema.Boolean,
  model: Schema.NullOr(TrimmedNonEmptyString),
  delegatesUsd: Schema.Number,
});
export type ThreadCostRun = typeof ThreadCostRun.Type;

export const ThreadCostDetail = Schema.Struct({
  threadId: ThreadId,
  runs: Schema.Array(ThreadCostRun),
  byModel: Schema.Array(
    Schema.Struct({
      model: TrimmedNonEmptyString,
      usd: Schema.Number,
      turns: NonNegativeInt,
      unpriced: Schema.Boolean,
      partial: Schema.Boolean,
    }),
  ),
  delegates: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.String,
      usd: Schema.Number,
      model: Schema.NullOr(TrimmedNonEmptyString),
      ...CostFlags,
    }),
  ),
  ownUsd: Schema.Number,
  delegatesUsd: Schema.Number,
  ...CostFlags,
});
export type ThreadCostDetail = typeof ThreadCostDetail.Type;

export class ThreadCostError extends Schema.TaggedError<ThreadCostError>()("ThreadCostError", {
  detail: Schema.String,
}) {}

export const THREAD_COST_SUMMARIES_MAX = 200;

const ThreadCostSummariesRpc = Rpc.make(FORK_THREAD_COST_METHODS.summaries, {
  payload: Schema.Struct({
    threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(THREAD_COST_SUMMARIES_MAX)),
  }),
  success: Schema.Array(ThreadCostSummary),
  error: Schema.Union([ThreadCostError, EnvironmentAuthorizationError]),
});

const ThreadCostDetailRpc = Rpc.make(FORK_THREAD_COST_METHODS.detail, {
  payload: Schema.Struct({ threadId: ThreadId }),
  success: ThreadCostDetail,
  error: Schema.Union([ThreadCostError, EnvironmentAuthorizationError]),
});

export const ForkThreadCostRpcGroup = RpcGroup.make(ThreadCostSummariesRpc, ThreadCostDetailRpc);

export const FORK_THREAD_COST_RPC_SCOPES = {
  [FORK_THREAD_COST_METHODS.summaries]: AuthOrchestrationReadScope,
  [FORK_THREAD_COST_METHODS.detail]: AuthOrchestrationReadScope,
} as const;
