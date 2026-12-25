import { relayableMessageDispatch, wakeErrorReason } from "@t3tools/client-runtime/fork/wake";
import { deriveThreadTitleSeed } from "@t3tools/client-runtime/operations";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import type * as Atom from "effect/reactivity/Atom";
import { type M, getMessages, msg } from "gt-react-native";

import { serializeComposerMessageForServer } from "../../lib/composerContext";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  resolveQueuedThreadSettings,
  type QueuedThreadMessage,
} from "../../state/thread-outbox-model";
import { wakeEnvironment } from "./wakeState";

type QueuedWakeRelay = NonNullable<QueuedThreadMessage["wakeRelay"]>;
type OutboxWakeState = {
  choice: Atom.Type<ReturnType<typeof wakeEnvironment.threadChoiceAtom>>;
  rows: Atom.Type<ReturnType<typeof wakeEnvironment.messagesAtom>>;
};

export function readOutboxWakeState(
  get: <A>(atom: Atom.Atom<A>) => A,
  queues: Readonly<Record<string, ReadonlyArray<QueuedThreadMessage>>>,
) {
  const states = new Map<string, OutboxWakeState>();
  for (const [key, [head]] of Object.entries(queues)) {
    if (head) {
      states.set(key, {
        choice: get(wakeEnvironment.threadChoiceAtom(head)),
        rows: get(wakeEnvironment.messagesAtom(head)),
      });
    }
  }
  return states;
}

export function hasOutboxRelayReceipt(
  message: QueuedThreadMessage,
  state: OutboxWakeState | undefined,
) {
  return (
    message.wakeRelay !== undefined &&
    state?.rows.some(
      ({ item, awaitingSnapshot }) =>
        !awaitingSnapshot && item.command.commandId === message.commandId,
    )
  );
}

export function planOutboxWake(
  message: QueuedThreadMessage,
  state: OutboxWakeState | undefined,
  isConnected: (environmentId: EnvironmentId) => boolean,
  thread: EnvironmentThreadShell | undefined,
  config: ServerConfig | undefined,
):
  | { kind: "relay"; relay: QueuedWakeRelay }
  | { kind: "wake"; waker: EnvironmentId }
  | { kind: "wait" | "direct" } {
  const connected = isConnected(message.environmentId);
  const choice = state?.choice;
  const pinned = message.wakeRelay;
  if (pinned !== undefined) {
    if (isConnected(pinned.environmentId)) return { kind: "relay", relay: pinned };
    return { kind: connected && !choice?.pending ? "direct" : "wait" };
  }
  const relay = prepareWakeRelay(message, choice?.relay?.environmentId, thread, config);
  if (relay !== null) return { kind: "relay", relay };
  if (choice?.pending) return { kind: "wait" };
  const waker = choice?.waker?.environmentId;
  return !connected && waker !== undefined ? { kind: "wake", waker } : { kind: "direct" };
}

function prepareWakeRelay(
  message: QueuedThreadMessage,
  relay: EnvironmentId | undefined,
  thread: EnvironmentThreadShell | undefined,
  config: ServerConfig | undefined,
): QueuedWakeRelay | null {
  if (
    relay === undefined ||
    thread === undefined ||
    message.creation !== undefined ||
    message.attachments.length > 0 ||
    message.compactBeforeSend
  )
    return null;
  const settings = resolveQueuedThreadSettings(message, thread, config?.providers);
  const command = relayableMessageDispatch(
    {
      creationSource: "mobile",
      threadId: message.threadId,
      message: {
        messageId: message.messageId,
        role: "user",
        ...serializeComposerMessageForServer(message.text, message.context),
        attachments: [],
      },
      ...settings,
      createdAt: message.createdAt,
      dispatchMode: message.dispatchMode ?? "start",
      ...(message.freshContext ? { freshContext: true } : {}),
    },
    message.commandId,
  );
  return command === null
    ? null
    : {
        environmentId: relay,
        command,
        runtimeMode: settings.runtimeMode,
        interactionMode: settings.interactionMode,
      };
}

// Planning is synchronous, so the translated title seed is added when the relay is pinned.
export function titleWakeRelay(
  message: QueuedThreadMessage,
  relay: QueuedWakeRelay,
  resolve: M,
): QueuedWakeRelay {
  return {
    ...relay,
    command: { ...relay.command, titleSeed: deriveThreadTitleSeed(message, resolve) },
  };
}

export async function releaseWakeRelayForEdit(message: QueuedThreadMessage) {
  const relay = message.wakeRelay;
  if (relay === undefined) return true;
  const result = await runAtomCommand(
    appAtomRegistry,
    wakeEnvironment.cancel,
    {
      environmentId: relay.environmentId,
      input: { commandId: message.commandId },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag === "Success") return true;
  if (wakeErrorReason(squashAtomCommandFailure(result)) === "not-found") return true;
  // The waker may still hold a copy; editing anyway could deliver both versions.
  const m = await getMessages();
  throw new Error(
    m(
      msg(
        "This message is waiting on another environment to wake its machine. Edit it once that environment is reachable.",
      ),
    ),
  );
}
