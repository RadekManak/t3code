import { useAtomValue } from "@effect/atom-react";
import {
  latestExecutedModel,
  rootProviderTurnsForRun,
  runModelInfo,
} from "@t3tools/client-runtime/fork/turnModel";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@t3tools/client-runtime/state/shell";
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ChatMessage } from "../../types";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { use } from "react";

import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useClientSettings } from "../../hooks/useSettings";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { CostAmount, MakerDot } from "./CostParts";
import { modelDisplayName } from "./modelNames";
import { useThreadCostDetail } from "./threadCostState";

const EMPTY_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("fork-turn-model:empty-shell"),
);
const EMPTY_STRUCTURE_ATOM = Atom.make<EnvironmentThreadStructure | null>(null).pipe(
  Atom.withLabel("fork-turn-model:empty-structure"),
);

const Separator = () => <span aria-hidden>·</span>;

/** With turn cost on, a turn's closing row stays visible so its cost does not hide behind hover. */
export function useTurnCostPinned(
  message: ChatMessage,
  foldedRunIds: ReadonlySet<RunId> | undefined,
): boolean {
  const showTurnCost = useClientSettings((settings) => settings.forkShowTurnCost === true);
  return (
    showTurnCost &&
    !message.streaming &&
    message.runId !== null &&
    foldedRunIds?.has(message.runId) !== true
  );
}

/**
 * `· ● Opus 5.5 · high · $0.71 +0.11` for a turn. With no run id it follows the running turn and
 * leaves the cost out until the turn ends.
 */
export function TurnModelChip({ runId }: { runId: RunId | null }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const ref = ctx.threadRef;
  const activeRunId = useAtomValue(
    ref === null || runId !== null
      ? EMPTY_SHELL_ATOM
      : environmentThreadShells.threadShellAtom(ref),
    (shell) => shell?.runtime?.activeRunId ?? null,
  );
  const targetRunId = runId ?? activeRunId;
  const executed = useAtomValue(
    ref === null ? EMPTY_STRUCTURE_ATOM : environmentThreadDetails.quietThreadAtom(ref),
    (structure) =>
      structure === null || targetRunId === null
        ? null
        : (latestExecutedModel(rootProviderTurnsForRun(structure.projection, targetRunId)) ?? null),
  );
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(ctx.activeThreadEnvironmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const showTurnCost = useClientSettings((settings) => settings.forkShowTurnCost === true);
  const detail = useThreadCostDetail(ref, showTurnCost && runId !== null);
  const run = ctx.runs.find((candidate) => candidate.id === targetRunId);
  if (run === undefined) return null;

  const models = providers.find(
    (provider) => provider.instanceId === run.providerInstanceId,
  )?.models;
  const info = runModelInfo(
    run,
    executed === null ? [] : [{ ordinal: 1, model: executed }],
    models,
  );
  const selectedName = modelDisplayName(providers, info.selected.model, run.providerInstanceId);
  const executedName =
    info.executed === undefined
      ? null
      : modelDisplayName(providers, info.executed, run.providerInstanceId);
  const cost = runId === null ? undefined : detail?.runs.find((entry) => entry.runId === runId);

  return (
    <span className="inline-flex min-w-0 items-center gap-1 text-sm text-muted-foreground tabular-nums">
      <Separator />
      <MakerDot model={info.executed ?? info.selected.model} />
      <span className="truncate">{selectedName}</span>
      {info.selected.effort ? (
        <>
          <Separator />
          <span className="shrink-0">{info.selected.effort.label}</span>
        </>
      ) : null}
      {info.mismatch && executedName !== null ? (
        <SharedTooltipTrigger
          render={<span className="shrink-0 text-warning-foreground" />}
          label={gt`Ran on ${{ executed: executedName }} (selected ${{ selected: selectedName }})`}
        >
          ⚠ {executedName}
        </SharedTooltipTrigger>
      ) : null}
      {cost !== undefined ? (
        <>
          <Separator />
          <CostAmount
            usd={cost.usd}
            delegatesUsd={cost.delegatesUsd}
            flags={{ unpriced: cost.unpriced, partial: cost.partial }}
            className="shrink-0"
          />
        </>
      ) : null}
    </span>
  );
}
