import { normalizeModelId } from "@t3tools/contracts/rpc";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RunAttempt,
} from "@t3tools/contracts/orchestrationV2";
import { type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type RunId } from "@t3tools/contracts/baseSchemas";
import { type ServerProviderModel } from "@t3tools/contracts/server";

import { resolveEffort } from "../handoff.ts";

export { modelMaker, normalizeModelId, type ModelMaker } from "@t3tools/contracts/rpc";

type TurnModelSource = Pick<OrchestrationV2ProviderTurn, "ordinal" | "model" | "turnTokenUsage">;

export interface RunModelInfo {
  readonly selected: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly effort?: { readonly value: string; readonly label: string };
  };
  /** The model the provider reported running, when it reported one. */
  readonly executed?: string;
  readonly mismatch: boolean;
}

// Aliases such as `opus` or `default` name a family, so they match any model that contains them.
const sameModel = (selected: string, executed: string) => {
  const a = normalizeModelId(selected);
  const b = normalizeModelId(executed);
  return a === "default" || a.includes(b) || b.includes(a);
};

/** The model the latest provider turn reported running, if any did. */
export function latestExecutedModel(turns: ReadonlyArray<TurnModelSource>): string | undefined {
  let executed: string | undefined;
  let latestOrdinal = -1;
  for (const turn of turns) {
    const model = turn.model ?? turn.turnTokenUsage?.models?.[0];
    if (model !== undefined && turn.ordinal > latestOrdinal) {
      executed = model;
      latestOrdinal = turn.ordinal;
    }
  }
  return executed;
}

/** The model a run asked for, and the one its latest provider turn reported running. */
export function runModelInfo(
  run: { readonly providerInstanceId: ProviderInstanceId; readonly modelSelection: ModelSelection },
  providerTurnsForRun: ReadonlyArray<TurnModelSource>,
  models?: ReadonlyArray<ServerProviderModel>,
): RunModelInfo {
  const executed = latestExecutedModel(providerTurnsForRun);
  const effort = resolveEffort(run.modelSelection, models);
  return {
    selected: {
      instanceId: run.providerInstanceId,
      model: run.modelSelection.model,
      ...(effort === undefined ? {} : { effort }),
    },
    ...(executed === undefined ? {} : { executed }),
    mismatch: executed !== undefined && !sameModel(run.modelSelection.model, executed),
  };
}

/** A run's main-agent provider turns; native subagents run on other provider threads. */
export function rootProviderTurnsForRun<
  T extends Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "providerThreadId">,
>(
  projection: {
    readonly attempts: ReadonlyArray<
      Pick<OrchestrationV2RunAttempt, "id" | "runId" | "providerThreadId">
    >;
    readonly providerTurns: ReadonlyArray<T>;
  },
  runId: RunId,
): ReadonlyArray<T> {
  const attempts = new Map(
    projection.attempts
      .filter((attempt) => attempt.runId === runId)
      .map((attempt) => [attempt.id, attempt.providerThreadId]),
  );
  return projection.providerTurns.filter(
    (turn) =>
      turn.runAttemptId !== null && attempts.get(turn.runAttemptId) === turn.providerThreadId,
  );
}
