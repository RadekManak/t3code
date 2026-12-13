import { type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { type CommandId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { WakeRelayCommand } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";

import type { StartThreadTurnInput } from "../../operations/commands.ts";

// Servers without native resume dispatch the fallback text verbatim.
const MANUAL_CONTINUATION_FALLBACK_TEXT = "Continue where you left off.";
const isRelayCommand = Schema.is(WakeRelayCommand);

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
  if (
    input.message.attachments.length > 0 ||
    input.bootstrap?.createThread !== undefined ||
    input.bootstrap?.prepareWorktree !== undefined
  )
    return null;
  const command = existingThreadMessageDispatch(input, commandId, [], input.message.context);
  return isRelayCommand(command) ? command : null;
}
