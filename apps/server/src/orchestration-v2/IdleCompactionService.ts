import {
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  compactionDispatch,
  idleWindowForProvider,
  thresholdCompactionTokens,
} from "../fork/compaction/compactionDecision.ts";
import { compactionCandidate } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRunId: RunId) {
      let runId = completedRunId;
      let checkThreshold = true;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const instance = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]
          : undefined;
        const driver = instance?.driver ?? thread.providerInstanceId;
        if (
          (driver !== "antigravity" &&
            resolveIdleCompaction(current, thread.providerInstanceId) !== "beforeCacheExpires") ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [runId],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        if (
          records.thread.providerInstanceId !== thread.providerInstanceId ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        )
          return;
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== runId) {
          runId = latestRun.id;
          checkThreshold = true;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const candidate = compactionCandidate(records, nowMs);
        if (candidate?.latestRun.id !== runId) return;
        if (
          candidate.providerThread.driver === "antigravity" &&
          (yield* orchestrator.awaitRunCheckpointCapture(candidate.latestRun))
        )
          continue;
        const tokens = checkThreshold ? thresholdCompactionTokens(candidate, current) : undefined;
        if (tokens !== undefined) {
          yield* orchestrator.dispatch(
            compactionDispatch(threadId, runId, { type: "threshold", tokens }),
          );
          return;
        }
        if (
          resolveIdleCompaction(current, records.thread.providerInstanceId) !== "beforeCacheExpires"
        )
          return;
        const window = idleWindowForProvider(candidate, nowMs);
        if (window === null) return;
        if (nowMs < window.startMs) {
          checkThreshold = false;
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        if (
          candidate.providerThread.driver !== "antigravity" &&
          (yield* orchestrator.awaitRunCheckpointCapture(candidate.latestRun))
        )
          continue;
        yield* orchestrator.dispatch(
          compactionDispatch(threadId, runId, { type: "idle", estimated: true }),
        );
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload.id))
          : Effect.void,
      ),
    );
  });
  return { start };
});
