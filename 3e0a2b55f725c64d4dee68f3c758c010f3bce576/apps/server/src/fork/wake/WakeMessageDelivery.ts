import { CommandId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import {
  type WakeRelayCommand,
  type WakeRelayDelivery,
  type WakeRelayLaunch,
} from "@t3tools/contracts/rpc";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as Threads from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerRuntimeStartup from "../../serverRuntimeStartup.ts";
import { KeepAwakeHolds } from "../keepAwake/KeepAwakeHolds.ts";

/** Keeps the target awake between relayed messages; each delivery renews it. */
const DELIVERY_HOLD = Duration.seconds(60);

const TRANSIENT = new Set([
  "OrchestratorDispatchError",
  "OrchestratorDomainEventStreamError",
  "OrchestratorProjectionError",
]);
const tagOf = (value: unknown) =>
  typeof value === "object" && value !== null && "_tag" in value ? value._tag : undefined;
/** The relay retries an unavailable target and gives up on a rejected message. */
const outcomeOf = (error: unknown) =>
  TRANSIENT.has(String(tagOf(error))) ||
  (tagOf(error) === "ThreadLaunchError" &&
    typeof error === "object" &&
    error !== null &&
    "cause" in error &&
    TRANSIENT.has(String(tagOf(error.cause))))
    ? ("unavailable" as const)
    : ("rejected" as const);

// Retries carry the same command id, so the launch replays instead of starting a second thread.
const launchWakeThread = Effect.fn("WakeMessageDelivery.launch")(function* (
  launches: ThreadLaunch.ThreadLaunchService["Service"],
  command: WakeRelayCommand,
  launch: WakeRelayLaunch,
) {
  const result = yield* Effect.gen(function* () {
    const workspaceStrategy = yield* launches.resolveClientWorkspaceStrategy(launch);
    yield* launches.checkWorktreeBase({
      commandId: launch.commandId,
      projectId: launch.projectId,
      workspaceStrategy,
    });
    return yield* launches.launch({
      commandId: launch.commandId,
      threadId: command.threadId,
      projectId: launch.projectId,
      title: launch.title,
      ...(launch.generateTitle === undefined ? {} : { generateTitle: launch.generateTitle }),
      modelSelection: launch.modelSelection,
      runtimeMode: launch.runtimeMode,
      interactionMode: launch.interactionMode,
      workspaceStrategy,
      ...(launch.group === undefined ? {} : { group: launch.group }),
      initialMessage: {
        messageId: command.messageId,
        text: command.text,
        attachments: [],
        ...(command.context === undefined ? {} : { context: command.context }),
      },
      createdBy: "user",
      creationSource: launch.creationSource ?? command.creationSource,
    });
  }).pipe(Effect.result);
  return result._tag === "Success" ? ("delivered" as const) : outcomeOf(result.failure);
});

export const deliverWakeMessage = Effect.fn("WakeMessageDelivery.deliver")(function* ({
  command,
  runtimeMode,
  interactionMode,
  launch,
}: WakeRelayDelivery) {
  const threads = yield* Threads.ThreadManagementService;
  const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
  const launches = yield* Effect.serviceOption(ThreadLaunch.ThreadLaunchService);
  yield* (yield* KeepAwakeHolds).lease("wake-relay-delivery", DELIVERY_HOLD);
  return yield* startup.enqueueCommand(
    Effect.gen(function* () {
      const thread = yield* threads.getThreadShell(command.threadId);
      // A later message to the same new thread, or a direct send after the wake, finds it made.
      if (
        launch !== undefined &&
        (thread === null || (yield* threads.hasReceipt(launch.commandId)))
      ) {
        return Option.isSome(launches)
          ? yield* launchWakeThread(launches.value, command, launch)
          : ("rejected" as const);
      }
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
      return result._tag === "Success" ? "delivered" : outcomeOf(result.failure);
    }),
  );
});
