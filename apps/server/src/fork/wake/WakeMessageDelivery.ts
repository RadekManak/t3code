import { CommandId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { type WakeRelayDelivery } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";

import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerRuntimeStartup from "../../serverRuntimeStartup.ts";

export const deliverWakeMessage = Effect.fn("WakeMessageDelivery.deliver")(function* ({
  command,
  runtimeMode,
  interactionMode,
}: WakeRelayDelivery) {
  const threads = yield* Threads.ThreadManagementService;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  return yield* startup.enqueueCommand(
    Effect.gen(function* () {
      const thread = yield* threads.getThreadShell(command.threadId);
      if (thread === null || thread.deletedAt !== null) return "not-found";
      const { commandId, threadId } = command;
      const commands: OrchestrationV2Command[] = [];
      const runtimeModeChanged = runtimeMode !== undefined && runtimeMode !== thread.runtimeMode;
      const interactionModeChanged =
        interactionMode !== undefined && interactionMode !== thread.interactionMode;
      // A mode command detaches live sessions on some providers, so skip unchanged modes.
      const needsSettings =
        (runtimeModeChanged || interactionModeChanged) && !(yield* threads.hasReceipt(commandId));
      if (needsSettings && runtimeModeChanged) {
        commands.push({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make(`${commandId}:runtime-mode`),
          threadId,
          runtimeMode,
        });
      }
      if (needsSettings && interactionModeChanged) {
        commands.push({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make(`${commandId}:interaction-mode`),
          threadId,
          interactionMode,
        });
      }
      commands.push(command);
      const result = yield* Effect.forEach(commands, threads.dispatch, { discard: true }).pipe(
        Effect.result,
      );
      if (result._tag === "Success") return "delivered";
      switch (result.failure._tag) {
        case "OrchestratorDispatchError":
        case "OrchestratorDomainEventStreamError":
        case "OrchestratorProjectionError":
          return "unavailable";
        default:
          return "rejected";
      }
    }),
  );
});
