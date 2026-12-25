import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_WAKE_METHODS,
  wakeReadRpcRequiredScopes,
  WakeError,
  type WakeRelayEnqueue,
  type WakeRelayItem,
  type WakeRelaySnapshot,
  type WakeTargets,
} from "@t3tools/contracts/rpc";
import { sessionGrantsScope } from "@t3tools/contracts/auth";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentPresentation } from "../../connection/presentation.ts";
import { resendAfterSocketLoss } from "../../operations/commands.ts";
import { requestGuarded } from "../../rpc/client.ts";
import type { EnvironmentRegistry } from "../../connection/registry.ts";
import { createCommandPermissions } from "../../state/commandPermissions.ts";
import { createEnvironmentSessionAtoms } from "../../state/session.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "../../state/runtime.ts";

export { relayableMessageDispatch } from "./messageDispatch.ts";

interface Waker {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface WakeChoice {
  readonly waker: Waker | null;
  readonly relay: Waker | null;
  readonly setup: Waker | null;
}

const NO_WAKE: WakeChoice = { waker: null, relay: null, setup: null };

export function chooseWaker(
  target: EnvironmentId,
  connected: boolean,
  hosts: readonly (Waker & { readonly settings: WakeTargets })[],
): WakeChoice {
  if (connected) return NO_WAKE;
  const waker = hosts.find((host) => host.settings.wakeable.includes(target));
  const relay = hosts.find((host) => host.settings.relayable.includes(target));
  const setup = hosts.find((host) =>
    host.settings.links.some((link) => link.environmentId === target),
  );
  return {
    waker: waker === undefined ? null : { environmentId: waker.environmentId, label: waker.label },
    relay: relay === undefined ? null : { environmentId: relay.environmentId, label: relay.label },
    setup:
      waker !== undefined || setup === undefined
        ? null
        : { environmentId: setup.environmentId, label: setup.label },
  };
}

export interface RelayMessage {
  readonly waker: Waker;
  readonly item: WakeRelayItem;
  readonly delivered: boolean;
  readonly awaitingSnapshot?: true;
  readonly canManage: boolean;
}

function applyRelaySnapshot(
  previous: readonly RelayMessage[],
  waker: Waker,
  snapshot: WakeRelaySnapshot,
  thread: ScopedThreadRef,
  canManage: boolean,
): readonly RelayMessage[] {
  const live = snapshot.items
    .filter(
      (item) =>
        item.targetEnvironmentId === thread.environmentId &&
        item.command.threadId === thread.threadId,
    )
    .map((item) => ({ waker, item, delivered: false, canManage }));
  const liveIds = new Set(live.map((row) => row.item.command.commandId));
  const closed = new Map(snapshot.closed.map((entry) => [entry.commandId, entry.outcome]));
  return [
    ...previous.flatMap((row): RelayMessage[] => {
      const id = row.item.command.commandId;
      if (row.waker.environmentId !== waker.environmentId || liveIds.has(id)) return [];
      const outcome = closed.get(id);
      if (outcome === "delivered") return [{ waker, item: row.item, delivered: true, canManage }];
      return outcome === undefined && row.awaitingSnapshot ? [{ ...row, canManage }] : [];
    }),
    ...live,
  ];
}

const EMPTY_MESSAGES: readonly RelayMessage[] = [];

export function createWakeEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  presentations: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>,
) {
  const list = createEnvironmentQueryAtomFamily(runtime, {
    label: "wake:targets",
    execute: (input: Record<string, never>) => requestGuarded(FORK_WAKE_METHODS.list, input),
    staleTimeMs: 30_000,
    refreshIntervalMs: 30_000,
  });
  const info = createEnvironmentQueryAtomFamily(runtime, {
    label: "wake:adapters",
    execute: (input: { readonly environmentId: EnvironmentId }) =>
      requestGuarded(FORK_WAKE_METHODS.info, input),
    staleTimeMs: 30_000,
  });
  const save = createEnvironmentRpcCommand(runtime, {
    label: "wake:save",
    tag: FORK_WAKE_METHODS.save,
    onSuccess: ({ environmentId }, registry) =>
      Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
  });
  const remove = createEnvironmentRpcCommand(runtime, {
    label: "wake:remove",
    tag: FORK_WAKE_METHODS.remove,
    onSuccess: ({ environmentId }, registry) =>
      Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
  });
  const send = createEnvironmentRpcCommand(runtime, {
    label: "wake:send",
    tag: FORK_WAKE_METHODS.send,
  });
  const enqueuePermission = createCommandPermissions(runtime, FORK_WAKE_METHODS.enqueue);
  const cancel = createEnvironmentRpcCommand(runtime, {
    label: "wake:cancel",
    tag: FORK_WAKE_METHODS.cancel,
  });
  const retry = createEnvironmentRpcCommand(runtime, {
    label: "wake:retry",
    tag: FORK_WAKE_METHODS.retry,
  });
  const nudge = createEnvironmentRpcCommand(runtime, {
    label: "wake:nudge",
    tag: FORK_WAKE_METHODS.nudge,
  });
  const subscribe = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "wake:relay",
    tag: FORK_WAKE_METHODS.subscribe,
  });
  const sessions = createEnvironmentSessionAtoms(runtime);
  const relayReadScopes = wakeReadRpcRequiredScopes(FORK_WAKE_METHODS.subscribe) ?? [];
  const canReadRelayAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const session = AsyncResult.getOrElse(
        get(sessions.sessionStateAtom(environmentId)),
        () => null,
      );
      return (
        session !== null && relayReadScopes.every((scope) => sessionGrantsScope(session, scope))
      );
    }),
  );

  const supportedHostsAtom = Atom.make((get) =>
    [...get(presentations)].flatMap(([environmentId, machine]) =>
      machine.serverConfig?.environment.capabilities.forkWake === true &&
      get(send.permissionAtom(environmentId))
        ? [
            {
              environmentId,
              label: machine.entry.target.label,
              connected: machine.connection.phase === "connected",
              canEnqueue: get(enqueuePermission.permissionAtom(environmentId)),
            },
          ]
        : [],
    ),
  ).pipe(Atom.withLabel("wake:hosts"));

  const settingsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(supportedHostsAtom).some((host) => host.environmentId === environmentId && host.connected)
        ? get(list({ environmentId, input: {} }))
        : null,
    ),
  );
  const routesAtom = Atom.make((get) =>
    get(supportedHostsAtom).flatMap((host) => {
      const settings = get(settingsAtom(host.environmentId));
      return settings !== null && AsyncResult.isSuccess(settings)
        ? [
            {
              ...host,
              settings: host.canEnqueue ? settings.value : { ...settings.value, relayable: [] },
            },
          ]
        : [];
    }),
  ).pipe(Atom.withLabel("wake:routes"));

  const choiceAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      get(presentations).get(environmentId)?.connection.phase === "connected"
        ? NO_WAKE
        : chooseWaker(environmentId, false, get(routesAtom)),
    ),
  );
  const nudgeHosts = Atom.family((target: EnvironmentId) =>
    Atom.make((get) => {
      if (get(presentations).get(target)?.connection.phase !== "connected") return [];
      return get(supportedHostsAtom).flatMap(({ environmentId, connected, canEnqueue }) => {
        if (!connected || !canEnqueue || !get(canReadRelayAtom(environmentId))) return [];
        const snapshot = get(subscribe({ environmentId, input: {} }));
        return AsyncResult.isSuccess(snapshot) &&
          snapshot.value.items.some(
            (item) => item.targetEnvironmentId === target && item.state.type !== "failed",
          )
          ? [environmentId]
          : [];
      });
    }),
  );
  const watchNudges = Atom.family((target: EnvironmentId) =>
    Atom.make((get) => {
      let nudged = new Set<EnvironmentId>();
      get.subscribe(
        nudgeHosts(target),
        (hosts) => {
          for (const environmentId of hosts) {
            if (nudged.has(environmentId)) continue;
            void runAtomCommand(
              get.registry,
              nudge,
              { environmentId, input: { environmentId: target } },
              {
                reportFailure: false,
                reportDefect: false,
              },
            );
          }
          nudged = new Set(hosts);
        },
        { immediate: true },
      );
    }),
  );
  const threadRelayKey = ({ environmentId, threadId }: ScopedThreadRef) =>
    JSON.stringify([environmentId, threadId]);
  const threadRelayAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    const atom = Atom.writable(
      (get) => {
        get(watchNudges(environmentId));
        const previous = Option.getOrElse(
          get.self<readonly RelayMessage[]>(),
          () => EMPTY_MESSAGES,
        );
        const messages = get(supportedHostsAtom).flatMap((host) => {
          if (!get(canReadRelayAtom(host.environmentId))) return [];
          const canManage = host.connected && host.canEnqueue;
          if (host.connected) {
            const snapshot = get(subscribe({ environmentId: host.environmentId, input: {} }));
            if (AsyncResult.isSuccess(snapshot)) {
              return applyRelaySnapshot(
                previous,
                host,
                snapshot.value,
                { environmentId, threadId },
                canManage,
              );
            }
          }
          return previous.flatMap((row) =>
            row.waker.environmentId === host.environmentId ? [{ ...row, canManage }] : [],
          );
        });
        return messages.length > 0 ? messages : EMPTY_MESSAGES;
      },
      (ctx, row: RelayMessage) => {
        const previous = ctx.get(atom);
        if (!previous.some(({ item }) => item.command.commandId === row.item.command.commandId)) {
          ctx.setSelf([...previous, row]);
        }
      },
    ).pipe(Atom.setIdleTTL(5 * 60_000));
    return atom;
  });
  const threadChoiceAtom = Atom.family((key: string) => {
    const [environmentId] = JSON.parse(key) as [EnvironmentId];
    return Atom.make((get) => {
      const choice = get(choiceAtom(environmentId));
      const live = get(threadRelayAtom(key)).find(
        ({ item, delivered }) => !delivered && item.state.type !== "failed",
      );
      return {
        ...choice,
        pending: live !== undefined,
        relay: live === undefined ? choice.relay : live.canManage ? live.waker : null,
      };
    });
  });
  const rememberEnqueue = Effect.fn("WakeRelay.rememberEnqueue")(function* (
    {
      environmentId,
      input,
    }: {
      environmentId: EnvironmentId;
      input: WakeRelayEnqueue;
    },
    registry: AtomRegistry.AtomRegistry,
  ) {
    if (!registry.get(canReadRelayAtom(environmentId))) return;
    const snapshot = registry.get(subscribe({ environmentId, input: {} }));
    if (
      AsyncResult.isSuccess(snapshot) &&
      snapshot.value.closed.some(({ commandId }) => commandId === input.command.commandId)
    )
      return;
    registry.set(
      threadRelayAtom(
        threadRelayKey({
          environmentId: input.targetEnvironmentId,
          threadId: input.command.threadId,
        }),
      ),
      {
        waker: {
          environmentId,
          label:
            registry.get(presentations).get(environmentId)?.entry.target.label ?? environmentId,
        },
        item: {
          ...input,
          state: { type: "waiting" },
          enqueuedAt: yield* DateTime.now,
          lastWakeSentAt: null,
          wakeWindowEndedAt: null,
          deliveryStarted: false,
        },
        delivered: false,
        awaitingSnapshot: true,
        canManage: true,
      },
    );
  });
  const enqueue = createEnvironmentRpcCommand(runtime, {
    label: "wake:enqueue",
    tag: FORK_WAKE_METHODS.enqueue,
    execute: (input) => resendAfterSocketLoss(requestGuarded(FORK_WAKE_METHODS.enqueue, input)),
    onSuccess: rememberEnqueue,
  });
  const enqueueOnce = createEnvironmentRpcCommand(runtime, {
    label: "wake:enqueue-once",
    tag: FORK_WAKE_METHODS.enqueue,
    onSuccess: rememberEnqueue,
  });

  return {
    settingsAtom,
    hostsAtom: supportedHostsAtom,
    routesAtom,
    choiceAtom,
    messagesAtom: (thread: ScopedThreadRef) => threadRelayAtom(threadRelayKey(thread)),
    threadChoiceAtom: (thread: ScopedThreadRef) => threadChoiceAtom(threadRelayKey(thread)),
    info,
    save,
    remove,
    send,
    enqueue,
    enqueueOnce,
    cancel,
    retry,
  };
}

export function wakeErrorReason(error: unknown): WakeError["reason"] | null {
  return typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    error._tag === "WakeError" &&
    "reason" in error
    ? (error as WakeError).reason
    : null;
}
