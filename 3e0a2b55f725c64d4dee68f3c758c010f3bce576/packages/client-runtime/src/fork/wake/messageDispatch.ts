import { type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { type CommandId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { WakeRelayCommand, WakeRelayLaunch } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";

import type { StartThreadTurnInput } from "../../operations/commands.ts";

// Servers without native resume dispatch the fallback text verbatim.
const MANUAL_CONTINUATION_FALLBACK_TEXT = "Continue where you left off.";
const isRelayCommand = Schema.is(WakeRelayCommand);
const isRelayLaunch = Schema.is(WakeRelayLaunch);

export function existingThreadMessageDispatch(
  input: StartThreadTurnInput,
  commandId: CommandId,
  attachments: readonly ChatAttachment[],
  context: OrchestrationMessageContext | undefined,
): WakeRelayCommand {
  const mode = input.dispatchMode ?? "auto";
  const continuation = mode === "start" ? input.manualContinuationOfRunId : undefined;
  return {
    type: "message.dispatch",
    commandId,
    createdBy: "user",
    creationSource: input.creationSource ?? "web",
    threadId: input.threadId,
    messageId: input.message.messageId,
    text:
      continuation !== undefined &&
      input.message.text.trim().length === 0 &&
      attachments.length === 0
        ? MANUAL_CONTINUATION_FALLBACK_TEXT
        : input.message.text,
    ...(continuation === undefined ? {} : { manualContinuationOfRunId: continuation }),
    ...(context ? { context } : {}),
    ...(input.message.idleCompaction === undefined
      ? {}
      : { idleCompaction: input.message.idleCompaction }),
    attachments,
    ...(input.titleSeed === undefined ? {} : { titleSeed: input.titleSeed }),
    ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
    ...(input.sourceProposedPlan === undefined ? {} : { sourcePlanRef: input.sourceProposedPlan }),
    ...(input.freshContext ? { freshContext: true } : {}),
    ...(mode === "start" || mode === "queue" ? {} : { deliveryIntent: mode }),
    dispatchMode: mode === "queue" ? { type: "queue_after_active" } : { type: "start_immediately" },
  };
}

export function relayableMessageDispatch(input: StartThreadTurnInput, commandId: CommandId) {
  if (input.bootstrap?.createThread !== undefined) return null;
  return relayableSend(input, commandId)?.command ?? null;
}

function newThreadLaunch(input: StartThreadTurnInput, commandId: CommandId) {
  const thread = input.bootstrap?.createThread;
  if (thread === undefined) return undefined;
  const worktree = input.bootstrap?.prepareWorktree;
  const workspaceStrategy =
    worktree !== undefined
      ? {
          type: "worktree" as const,
          ...(worktree.baseBranch === undefined ? {} : { baseRef: worktree.baseBranch }),
          ...(worktree.plainProjectBaseBranch === undefined
            ? {}
            : { plainProjectBaseRef: worktree.plainProjectBaseBranch }),
          ...(worktree.branch === undefined ? {} : { branch: worktree.branch }),
          ...(worktree.startFromOrigin === undefined
            ? {}
            : { startFromOrigin: worktree.startFromOrigin }),
          ...(worktree.repositories === undefined ? {} : { repositories: worktree.repositories }),
        }
      : thread.worktreePath
        ? {
            type: "existing_worktree" as const,
            worktreePath: thread.worktreePath,
            ...(thread.branch === null ? {} : { branch: thread.branch }),
          }
        : { type: "root" as const, ...(thread.branch === null ? {} : { branch: thread.branch }) };
  return {
    commandId,
    creationSource: input.creationSource ?? "web",
    threadId: input.threadId,
    projectId: thread.projectId,
    title: input.titleSeed ?? thread.title,
    generateTitle: input.titleSeed !== undefined,
    modelSelection: input.modelSelection ?? thread.modelSelection,
    runtimeMode: input.runtimeMode,
    interactionMode: input.interactionMode,
    workspaceStrategy,
    ...(thread.group === undefined ? {} : { group: thread.group }),
  };
}

/** A send the waker can hold, including the first message of a thread that does not exist yet. */
export function relayableSend(input: StartThreadTurnInput, commandId: CommandId) {
  if (input.message.attachments.length > 0) return null;
  const launch = newThreadLaunch(input, commandId);
  if (launch === undefined && input.bootstrap?.prepareWorktree !== undefined) return null;
  if (launch !== undefined && !isRelayLaunch(launch)) return null;
  const command = existingThreadMessageDispatch(input, commandId, [], input.message.context);
  if (!isRelayCommand(command)) return null;
  return launch === undefined ? { command } : { command, launch };
}
