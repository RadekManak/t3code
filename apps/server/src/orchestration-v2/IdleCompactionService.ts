<<<<<<< upstream v0.1.18-nightly.20261225.6800 (33e961a7f2d9) with the carries before 2ac0e5c16291
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts/orchestrationV2";
import { type ScheduledTask, scheduledTaskThreadMode } from "@t3tools/contracts/scheduledTask";
||||||| parent of 2ac0e5c16291
import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { IDLE_COMPACTION_TEXT } from "@t3tools/contracts/orchestrationV2";
import { scheduledTaskThreadMode } from "@t3tools/contracts/scheduledTask";
=======
import { type MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { scheduledTaskThreadMode } from "@t3tools/contracts/scheduledTask";
>>>>>>> 2ac0e5c16291 fork: compact every provider at its threshold and before its cache expires
import {
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts/settings";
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
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import { compactionCandidate } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

/** When this task next continues the thread's conversation, or null. */
function nextRunInThreadMs(task: ScheduledTask, threadId: ThreadId): number | null {
  if (
    !task.enabled ||
    task.threadId !== threadId ||
    scheduledTaskThreadMode(task) !== "continue" ||
    task.nextRunAt === null
  )
    return null;
  const nextRunMs = Date.parse(task.nextRunAt);
  return Number.isFinite(nextRunMs) ? nextRunMs : null;
}

/**
<<<<<<< upstream v0.1.18-nightly.20261225.6800 (33e961a7f2d9) with the carries before 2ac0e5c16291
 * Sends `/compact` to an idle Claude thread shortly before its prompt cache expires, or right
 * away after a scheduled run when no task continues it before expiry (Codex's cache never
 * expires). Timers live in memory, so a restart skips compactions still waiting.
||||||| parent of 2ac0e5c16291
 * Sends `/compact` to an idle Claude thread shortly before its prompt cache expires, or right
 * away when its scheduled task fires again after expiry (Codex's cache never expires). Timers
 * live in memory, so a restart skips compactions still waiting.
=======
 * Sends `/compact` to an idle thread shortly before its prompt cache expires, when it reaches its
 * context threshold (Antigravity), or right away when its scheduled task fires again after expiry.
 * Timers live in memory, so a restart skips compactions still waiting.
>>>>>>> 2ac0e5c16291 fork: compact every provider at its threshold and before its cache expires
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const backgroundCompactions = yield* BackgroundCompactions;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;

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
    return task === null ? null : nextRunInThreadMs(task, threadId);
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
            turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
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
<<<<<<< upstream v0.1.18-nightly.20261225.6800 (33e961a7f2d9) with the carries before 2ac0e5c16291
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== run.id) return;
        // The next scheduled run would miss the cache, so compact while it is warm, unless
        // this run's own native background work is still running.
        let compactNow =
          nextRunMs !== null && nextRunMs > window.endMs && !window.hasNativeBackgroundWork;
        if (compactNow) {
          // Another task may still reuse the warm cache.
          const { tasks } = yield* scheduledTasks.list();
          compactNow = tasks.every((task) => {
            const taskRunMs = nextRunInThreadMs(task, threadId);
            return taskRunMs === null || taskRunMs > window.endMs;
          });
        }
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
||||||| parent of 2ac0e5c16291
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== run.id) return;
        // The next scheduled run would miss the cache, so compact while it is warm, unless
        // this run's own native background work is still running.
        const compactNow =
          nextRunMs !== null && nextRunMs > window.endMs && !window.hasNativeBackgroundWork;
        if (!compactNow && recordsMode !== "beforeCacheExpires") return;
=======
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
        // The next scheduled run would miss the cache, so compact while it is warm, unless this
        // run's own native background work is still running.
        const compactNow =
          nextRunMs !== null && nextRunMs > window.endMs && !candidate.hasNativeBackgroundWork;
        if (!compactNow && mode !== "beforeCacheExpires") return;
>>>>>>> 2ac0e5c16291 fork: compact every provider at its threshold and before its cache expires
        if (!compactNow && nowMs < window.startMs) {
          checkThreshold = false;
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        // Dispatch treats the run as busy until its turn-end capture commits, and that commit
        // reports the run again, with its checkpoint, before the capture effect settles.
        if (
          !candidate.latestRun.checkpointId &&
          (yield* orchestrator.hasUnsettledCheckpointCapture(threadId))
        )
          return;
        if (
          !compactNow &&
          candidate.providerThread.driver !== "antigravity" &&
          (yield* orchestrator.awaitRunCheckpointCapture(candidate.latestRun))
        )
          continue;
        // A copy still being prepared answers this /compact once ready; a second compaction now
        // would discard it. If it is dropped instead, the next pass sends a plain /compact.
        // Past the cache expiry the window closes, so a copy that never settles sends nothing.
        if (records.thread.activeProviderThreadId !== null) {
          const waited = yield* backgroundCompactions
            .settled(records.thread.activeProviderThreadId)
            .pipe(Effect.timeoutOption(Duration.millis(window.endMs - nowMs)));
          if (Option.isNone(waited) || waited.value) continue;
        }
        // An owed wake is about to start its own run; a /compact now would get ahead of it.
        if (candidate.hasNativeBackgroundWork) {
          const session =
            candidate.providerThread.providerSessionId == null
              ? Option.none()
              : yield* providerSessions.get(candidate.providerThread.providerSessionId);
          if (
            Option.isSome(session) &&
            session.value.owesBackgroundWake !== undefined &&
            (yield* session.value.owesBackgroundWake(candidate.providerThread))
          )
            return;
        }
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
      Stream.runForEach(orchestrator.streamReactorEvents("lifecycle"), (event) =>
        event.type === "run.updated" && event.payload.status === "completed"
          ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload))
          : Effect.void,
      ),
    );
  });
  return { start };
});
