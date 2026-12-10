import {
  type ConsultAdvisorInput,
  type ConsultAdvisorResult,
  DEFAULT_ADVISOR_PROMPT,
  resolveAdvisorSettings,
} from "@t3tools/contracts/settings";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import {
  type OrchestratorMcpDelegateTaskResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "../../mcp/McpInvocationContext.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { visibleConversationItems } from "../../orchestration-v2/ContextHandoffService.ts";
import { turnItemsSinceContextBoundary } from "../../orchestration-v2/contextBoundary.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  ADVISOR_TRANSCRIPT_ITEM_TYPES,
  advisorContextMode,
  advisorCursor,
  advisorCursorMarker,
  advisorHelperInstruction,
  advisorIdentityMarker,
  composeAdvisorMessage,
  isAdvisorMessage,
  isFinishedItem,
  itemsAfterCursor,
  parseAdvisorCursor,
  renderTranscript,
  transcriptByteBudget,
  transcriptItems,
} from "./transcript.ts";

export interface AdvisorServiceShape {
  readonly consult: (
    scope: McpInvocationScope,
    input: ConsultAdvisorInput,
  ) => Effect.Effect<ConsultAdvisorResult, OrchestratorMcpFailure>;
}

export class AdvisorService extends Context.Service<AdvisorService, AdvisorServiceShape>()(
  "t3/fork/advisor/AdvisorService",
) {}

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const ACTIVE_TASK_STATUSES = new Set<OrchestrationV2Subagent["status"]>([
  "pending",
  "running",
  "waiting",
]);
const TERMINAL_RESULT_STATUSES = new Set<string>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const taskTime = (task: OrchestrationV2Subagent) =>
  DateTime.toEpochMillis(task.startedAt ?? task.updatedAt);

const runningNext = (link: string, pendingQuestion: boolean) =>
  pendingQuestion
    ? `The advisor asked a question at ${link}. Answer it with \`t3_pending_request\` on its thread, or leave it to the user; its advice wakes this thread when it lands.`
    : `The advisor is still thinking at ${link}. Its advice wakes this thread. Do not wait on it or poll it. Continue other work, and end your turn when none is left.`;

export const layer = Layer.effect(
  AdvisorService,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const orchestrator = yield* OrchestratorMcpService.OrchestratorMcpService;

    const readError = (cause: unknown) =>
      failure(
        "orchestration_error",
        `Unable to read the thread for the advisor: ${cause instanceof Error ? cause.message : String(cause)}`,
      );

    const cacheExpiresAt = (threadId: ThreadId) =>
      threads
        .getThreadRecords(threadId, ["providerTurns"], { latestProviderTurnUsageOnly: true })
        .pipe(
          Effect.map(
            ({ providerTurns }) =>
              providerTurns.filter((turn) => turn.status === "completed").at(-1)?.tokenUsage
                ?.promptCacheDeadline?.expiresAt,
          ),
          Effect.orElseSucceed(() => undefined),
        );

    /** A subagent whose own task carries the advisor marker is an advisor. */
    const isAdvisorThread = Effect.fn("AdvisorService.isAdvisorThread")(function* (
      scope: McpThreadInvocationScope,
    ) {
      if (scope.thread.subagent !== true) return false;
      const caller = yield* threads.getThreadRecords(scope.thread.threadId, []);
      const parentId = caller.thread.lineage.parentThreadId;
      if (parentId === null) return false;
      const parent = yield* threads.getThreadRecords(parentId, ["subagents"], {
        subagentChildThreadIds: [scope.thread.threadId],
      });
      return parent.subagents.some((task) => isAdvisorMessage(task.prompt));
    }, Effect.mapError(readError));

    const consult: AdvisorServiceShape["consult"] = Effect.fn("AdvisorService.consult")(
      function* (callerScope, input) {
        const scope = yield* requireThreadScope(callerScope, "consult_advisor");
        const settings = resolveAdvisorSettings(
          (yield* serverSettings.getSettings.pipe(Effect.mapError(readError))).advisor,
        );
        if (!settings.enabled) {
          return yield* failure(
            "capability_denied",
            "The advisor is off. Turn it on in Settings → Chat → Advisor.",
          );
        }
        if (settings.callers === "top-level" && scope.thread.subagent === true) {
          return yield* failure(
            "capability_denied",
            "Only top-level threads may consult the advisor here (Settings → Chat → Advisor).",
          );
        }
        if (yield* isAdvisorThread(scope)) {
          return yield* failure("capability_denied", "An advisor cannot consult an advisor.");
        }
        const target =
          input.target === undefined
            ? settings.target
            : {
                instanceId: input.target.providerInstanceId,
                model: input.target.model,
                ...(input.target.options === undefined ? {} : { options: input.target.options }),
              };
        if (target === null) {
          return yield* failure(
            "target_required",
            "No advisor model is set. Pick one in Settings → Chat → Advisor, or pass `target`.",
          );
        }
        const ref = { providerInstanceId: target.instanceId, model: target.model };
        const identity = advisorIdentityMarker(ref);
        const leadId = scope.thread.threadId;

        const lead = yield* threads
          .getThreadRecords(leadId, ["runs", "attempts", "subagents"])
          .pipe(Effect.mapError(readError));
        const newest = lead.subagents
          .filter(
            (task) =>
              task.origin === "app_owned" &&
              task.childThreadId !== null &&
              isAdvisorMessage(task.prompt, ref),
          )
          .toSorted((a, b) => taskTime(a) - taskTime(b))
          .at(-1);
        // An archived or deleted advisor thread rejects sends, so a new one takes its place.
        const latest =
          newest?.childThreadId == null
            ? undefined
            : yield* threads.getThreadRecords(newest.childThreadId, []).pipe(
                Effect.map(({ thread }) =>
                  thread.archivedAt === null && thread.deletedAt === null ? newest : undefined,
                ),
                Effect.orElseSucceed(() => undefined),
              );
        if (latest !== undefined && ACTIVE_TASK_STATUSES.has(latest.status)) {
          return yield* failure(
            "invalid_request",
            `The advisor is still answering an earlier question at ${threadLinkFor(scope, latest.childThreadId!)}. Its advice wakes this thread when it lands.`,
          );
        }

        const { turnItems } = yield* threads
          .getThreadRecords(leadId, ["turnItems"], {
            turnItemTypes: ADVISOR_TRANSCRIPT_ITEM_TYPES,
          })
          .pipe(Effect.mapError(readError));
        const bounded = turnItemsSinceContextBoundary({ runs: lead.runs, turnItems });
        const candidates = transcriptItems(visibleConversationItems(lead, bounded.turnItems));
        const items = candidates.filter(isFinishedItem);
        const nextCursor = advisorCursor(candidates);
        const question = assistantCitationsToPlainText(input.question);

        const cursor = latest === undefined ? undefined : parseAdvisorCursor(latest.prompt);
        const delta = cursor === undefined ? undefined : itemsAfterCursor(candidates, cursor);
        const mode = advisorContextMode({
          reuseWarmContext: settings.reuseWarmContext,
          lastTaskStatus: latest?.status,
          delta,
          cacheExpiresAt:
            latest?.childThreadId == null ? undefined : yield* cacheExpiresAt(latest.childThreadId),
          nowMs: yield* Clock.currentTimeMillis,
        });

        const prompt = settings.prompt === "" ? DEFAULT_ADVISOR_PROMPT : settings.prompt;
        const helperInstruction =
          settings.helper === null
            ? undefined
            : advisorHelperInstruction({
                providerInstanceId: settings.helper.instanceId,
                model: settings.helper.model,
                options: settings.helper.options,
              });
        const cursorMarker = advisorCursorMarker(nextCursor);
        const transcript = renderTranscript({
          items: mode === "warm" ? (delta ?? []) : items,
          maxBytes: transcriptByteBudget({
            transcriptTokens: settings.transcriptTokens,
            fixedParts:
              mode === "cold"
                ? [prompt, helperInstruction ?? "", leadId, question, identity, cursorMarker]
                : [question, identity, cursorMarker],
          }),
          commandOutputChars: settings.commandOutputChars,
        });
        const message = composeAdvisorMessage({
          mode,
          leadThreadId: leadId,
          prompt,
          helperInstruction,
          transcript: transcript.text,
          question,
          identity,
          cursor: nextCursor,
        });
        const clientRequestId =
          input.clientRequestId === undefined ? {} : { clientRequestId: input.clientRequestId };

        let threadId: ThreadId;
        let taskId: OrchestratorMcpDelegateTaskResult["taskId"] | undefined;
        if (latest?.childThreadId == null) {
          const started = yield* orchestrator.delegateTask(scope, {
            task: message,
            target: {
              providerInstanceId: target.instanceId,
              model: target.model,
              ...(target.options === undefined ? {} : { options: target.options }),
            },
            title: `Advisor · ${target.model}`,
            role: "general",
            mode: "async",
            ...clientRequestId,
          });
          if (started.childThreadId === null) {
            return yield* failure("orchestration_error", "The advisor did not start a thread.");
          }
          threadId = started.childThreadId;
          taskId = started.taskId;
        } else {
          threadId = latest.childThreadId;
          const sent = yield* orchestrator.sendToThread(scope, {
            threadId,
            message,
            mode: "queue",
            ...(mode === "cold" ? { freshContext: true } : {}),
            ...clientRequestId,
          });
          taskId = sent.taskId;
        }
        const link = threadLinkFor(scope, threadId);
        if (taskId === undefined || orchestrator.awaitTaskFor === undefined) {
          return yield* failure(
            "orchestration_error",
            `The advisor got the question at ${link}, but its task could not be followed.`,
          );
        }

        const result = yield* orchestrator.awaitTaskFor(scope, taskId);
        const terminal = TERMINAL_RESULT_STATUSES.has(result.status);
        return {
          status: terminal ? (result.status as ConsultAdvisorResult["status"]) : "running",
          advice: terminal ? (result.summary ?? result.latestTerminalSummary) : null,
          threadId,
          taskId,
          link: result.link ?? link,
          context: mode,
          ...(terminal
            ? {}
            : { next: runningNext(result.link ?? link, result.hasPendingQuestion) }),
        } satisfies ConsultAdvisorResult;
      },
    );

    return { consult } satisfies AdvisorServiceShape;
  }),
);
