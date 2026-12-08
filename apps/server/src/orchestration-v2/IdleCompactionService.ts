import {
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  scheduledTaskThreadMode,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import {
  compactionDispatch,
  idleWindowForProvider,
  thresholdCompactionTokens,
} from "../fork/compaction/compactionDecision.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
<<<<<<< upstream v0.1.17-nightly.20261217.6386 (180b54c5c5e6) with the carries before 5601542eccf2
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
||||||| parent of 5601542eccf2
import { idleCompactionWindow } from "./IdleCompaction.ts";
=======
import { compactionCandidate } from "./IdleCompaction.ts";
>>>>>>> 5601542eccf2 fork: compact every provider at its threshold and before its cache expires
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Sends `/compact` to an idle thread shortly before its prompt cache expires, when it reaches its
 * context threshold (Antigravity), or right away when its scheduled task fires again after expiry.
 * Timers live in memory, so a restart skips compactions still waiting.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const backgroundCompactions = yield* BackgroundCompactions;

  /** When the scheduled task that sent this run fires again in the same session, or null. */
  const nextScheduledRunMs = Effect.fn("IdleCompactionService.nextScheduledRunMs")(function* (
    threadId: ThreadId,
    userMessageId: MessageId,
  ) {
    const message = (yield* projections.getMessagesById(threadId, [userMessageId])).get(
      userMessageId,
    );
    if (message?.scheduledTaskId === undefined) return null;
    const task = yield* scheduledTasks.findSettled(message.scheduledTaskId);
    if (
      task === null ||
      !task.enabled ||
      task.threadId !== threadId ||
      scheduledTaskThreadMode(task) !== "continue" ||
      task.nextRunAt === null
    )
      return null;
    const nextRunMs = Date.parse(task.nextRunAt);
    return Number.isFinite(nextRunMs) ? nextRunMs : null;
  });

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (
      threadId: ThreadId,
      completedRun: { readonly id: RunId; readonly userMessageId: MessageId },
    ) {
      let run = completedRun;
      let checkThreshold = true;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const instance = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]
          : undefined;
        const driver = instance?.driver ?? thread.providerInstanceId;
        const mode = resolveIdleCompaction(current, thread.providerInstanceId);
        if (
          (driver !== "antigravity" && mode === "off") ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        )
          return;
        const nextRunMs = yield* nextScheduledRunMs(threadId, run.userMessageId);
        // Antigravity compacts at its context threshold whatever the idle mode is.
        const idleAllowed =
          mode === "beforeCacheExpires" || (mode === "onReturn" && nextRunMs !== null);
        if (driver !== "antigravity" && !idleAllowed) return;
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
            messageRunIds: [run.id],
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
        if (latestRun?.status === "completed" && latestRun.id !== run.id) {
          run = latestRun;
          checkThreshold = true;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const candidate = compactionCandidate(records, nowMs);
        if (candidate?.latestRun.id !== run.id) return;
        if (
          candidate.providerThread.driver === "antigravity" &&
          (yield* orchestrator.awaitRunCheckpointCapture(candidate.latestRun))
        )
          continue;
        const tokens = checkThreshold ? thresholdCompactionTokens(candidate, current) : undefined;
        if (tokens !== undefined) {
          yield* orchestrator.dispatch(
            compactionDispatch(threadId, run.id, { type: "threshold", tokens }),
          );
          return;
        }
        if (!idleAllowed) return;
        const window = idleWindowForProvider(candidate, nowMs);
        if (window === null) return;
        // The next scheduled run would miss the cache, so compact while it is warm.
        const compactNow = nextRunMs !== null && nextRunMs > window.endMs;
<<<<<<< upstream v0.1.17-nightly.20261217.6386 (180b54c5c5e6) with the carries before 5601542eccf2
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
        if (!compactNow && nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
||||||| parent of 5601542eccf2
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
=======
        if (!compactNow && mode !== "beforeCacheExpires") return;
>>>>>>> 5601542eccf2 fork: compact every provider at its threshold and before its cache expires
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (
<<<<<<< upstream v0.1.17-nightly.20261217.6386 (180b54c5c5e6) with the carries before 5601542eccf2
          !latestRun?.checkpointId &&
||||||| parent of 5601542eccf2
          compactNow &&
          !latestRun?.checkpointId &&
=======
          compactNow &&
          !candidate.latestRun.checkpointId &&
>>>>>>> 5601542eccf2 fork: compact every provider at its threshold and before its cache expires
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        )
          return;
<<<<<<< upstream v0.1.17-nightly.20261217.6386 (180b54c5c5e6) with the carries before 5601542eccf2
        // A copy still being prepared answers this /compact once ready; a second compaction now
        // would discard it. If it is dropped instead, the next pass sends a plain /compact.
        // Past the cache expiry the window closes, so a copy that never settles sends nothing.
        if (records.thread.activeProviderThreadId !== null) {
          const waited = yield* backgroundCompactions
            .settled(records.thread.activeProviderThreadId)
            .pipe(Effect.timeoutOption(Duration.millis(window.endMs - nowMs)));
          if (Option.isNone(waited) || waited.value) continue;
||||||| parent of 5601542eccf2
        if (!compactNow && nowMs < window.startMs) {
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
=======
        if (!compactNow && nowMs < window.startMs) {
          checkThreshold = false;
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
>>>>>>> 5601542eccf2 fork: compact every provider at its threshold and before its cache expires
        }
        if (
          !compactNow &&
          candidate.providerThread.driver !== "antigravity" &&
          (yield* orchestrator.awaitRunCheckpointCapture(candidate.latestRun))
        )
          continue;
        yield* orchestrator.dispatch(
          compactionDispatch(threadId, run.id, { type: "idle", estimated: true }),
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
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });
  return { start };
});
