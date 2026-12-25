import { type EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  FORK_WAKE_METHODS,
  FORK_WAKE_READ_RPC_SCOPES,
  wakeReadRpcRequiredScopes,
  WakeError,
  type WakeRelayEnqueue,
  type WakeRelayItem,
  type WakeRelaySnapshot,
  type WakeStatus,
  type WakeTargets,
  type WakeTry,
} from "@t3tools/contracts/rpc";
import { sessionGrantsScope } from "@t3tools/contracts/auth";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentPresentation } from "../../connection/presentation.ts";
import { resendAfterSocketLoss } from "../../operations/commands.ts";
import { requestGuarded } from "../../rpc/client.ts";
import { EnvironmentRegistry } from "../../connection/registry.ts";
import { createCommandPermissions } from "../../state/commandPermissions.ts";
import { createEnvironmentSessionAtoms } from "../../state/session.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "../../state/runtime.ts";

import { relayableSend } from "./messageDispatch.ts";

export { relayableMessageDispatch, relayableSend } from "./messageDispatch.ts";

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

/** How a machine that is not connected looks to the user; `null` means awake or unwakeable. */
export type WakePresence =
  | { readonly state: "asleep"; readonly waker: Waker }
  | {
      readonly state: "waking";
      readonly waker: Waker;
      readonly startedAt: DateTime.Utc;
      readonly deadline: DateTime.Utc;
    }
  | {
      readonly state: "failed";
      readonly waker: Waker;
      readonly failedAt: DateTime.Utc;
      readonly failure: WakeTry | null;
    };

/** Reconnect attempts while a machine wakes; the waker sees it answer within its own probe. */
const FAST_RETRY = Duration.seconds(3);

/** Keep-awake leases are renewed this often; a machine lets one go about a minute after the last. */
export const KEEP_AWAKE_RENEW_MS = 20_000;
/** Use within this window keeps the machine a client is on awake. */
const IN_USE_WINDOW_MS = 2 * 60_000;
// Lease ids are per client: two clients waiting on one machine must not release each other.
// oxlint-disable-next-line effecttsgo/global-random -- a module constant outside any Effect runtime; it only needs to differ between clients
const LEASE_CLIENT = Math.random().toString(36).slice(2, 10);
export const keepAwakeLeaseId = (local: string) => `${LEASE_CLIENT}:${local}`;

// oxlint-disable effecttsgo/global-date -- input handlers and timers call these outside an Effect runtime
let lastInteractionAt = 0;
/** Records that someone touched, typed or clicked in this client just now. */
export function noteInteraction(now = Date.now()) {
  lastInteractionAt = now;
}
export function usedRecently(now = Date.now()) {
  return now - lastInteractionAt < IN_USE_WINDOW_MS;
}
// oxlint-enable effecttsgo/global-date

/**
 * Whether a machine this client cannot use may be asleep. A refused, unapproved or switched-off
 * connection keeps its own state; a machine with no saved connection here may be asleep.
 */
function mayBeAsleep(machine: EnvironmentPresentation | undefined) {
  if (machine === undefined) return true;
  const { phase, awaitingApproval } = machine.connection;
  return (
    machine.entry.enabled &&
    phase !== "connected" &&
    phase !== "error" &&
    phase !== "unsupported" &&
    awaitingApproval !== true
  );
}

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
    execute: (input: { readonly environmentId: EnvironmentId; readonly live?: boolean }) =>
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
      mayBeAsleep(get(presentations).get(environmentId))
        ? chooseWaker(environmentId, false, get(routesAtom))
        : NO_WAKE,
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
      // A waker that stopped relaying this machine must not keep later messages pinned to it.
      const relays =
        live !== undefined &&
        get(routesAtom).some(
          (host) =>
            host.environmentId === live.waker.environmentId &&
            host.settings.relayable.includes(environmentId),
        );
      return {
        ...choice,
        pending: live !== undefined,
        relay: live === undefined ? choice.relay : live.canManage && relays ? live.waker : null,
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

  const test = createEnvironmentRpcCommand(runtime, {
    label: "wake:test",
    tag: FORK_WAKE_METHODS.test,
  });
  const lease = createEnvironmentRpcCommand(runtime, {
    label: "wake:lease",
    tag: FORK_WAKE_METHODS.lease,
  });
  const statusSubscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "wake:status",
    tag: FORK_WAKE_METHODS.status,
  });
  const statusReadScopes = wakeReadRpcRequiredScopes(FORK_WAKE_METHODS.status) ?? [
    FORK_WAKE_READ_RPC_SCOPES[FORK_WAKE_METHODS.status],
  ];
  const canReadStatusAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const session = AsyncResult.getOrElse(
        get(sessions.sessionStateAtom(environmentId)),
        () => null,
      );
      return (
        session !== null && statusReadScopes.every((scope) => sessionGrantsScope(session, scope))
      );
    }),
  );
  const statusesAtom = Atom.make((get) =>
    get(supportedHostsAtom).flatMap((host) => {
      if (
        !host.connected ||
        get(presentations).get(host.environmentId)?.serverConfig?.environment.capabilities
          .forkWakeLifecycle !== true ||
        !get(canReadStatusAtom(host.environmentId))
      )
        return [];
      const snapshot = get(statusSubscription({ environmentId: host.environmentId, input: {} }));
      return AsyncResult.isSuccess(snapshot)
        ? [
            {
              waker: { environmentId: host.environmentId, label: host.label },
              snapshot: snapshot.value,
            },
          ]
        : [];
    }),
  ).pipe(Atom.withLabel("wake:statuses"));
  const lastTryAtom = Atom.family((key: string) => {
    const [waker, target] = JSON.parse(key) as [EnvironmentId, EnvironmentId];
    return Atom.make(
      (get) =>
        get(statusesAtom)
          .find((entry) => entry.waker.environmentId === waker)
          ?.snapshot.tries.find((entry) => entry.environmentId === target)?.last ?? null,
    );
  });
  const statusAtom = Atom.family((target: EnvironmentId) =>
    Atom.make((get): { readonly waker: Waker; readonly status: WakeStatus } | null => {
      const found = get(statusesAtom).flatMap(({ waker, snapshot }) =>
        snapshot.statuses.flatMap((status) =>
          status.members.includes(target) ? [{ waker, status }] : [],
        ),
      );
      // A wake under way anywhere outranks an older failure from another waker.
      const at = ({ status }: (typeof found)[number]) =>
        DateTime.toEpochMillis(status.failedAt ?? status.startedAt);
      return (
        found.find(({ status }) => status.state === "waking") ??
        found.reduce<(typeof found)[number] | null>(
          (newest, next) => (newest === null || at(next) > at(newest) ? next : newest),
          null,
        )
      );
    }),
  );
  // A number, so status snapshots that keep the same wake do not restart the retry loop.
  const wakingDeadlineAtom = Atom.family((target: EnvironmentId) =>
    Atom.make((get) => {
      const found = get(statusAtom(target));
      return found?.status.state === "waking"
        ? DateTime.toEpochMillis(found.status.deadline)
        : null;
    }),
  );
  const fastRetryAtom = Atom.family((target: EnvironmentId) =>
    runtime.atom((get) => {
      const deadline = get(wakingDeadlineAtom(target));
      if (deadline === null) return Effect.void;
      return Effect.gen(function* () {
        const registry = yield* EnvironmentRegistry;
        while (DateTime.toEpochMillis(yield* DateTime.now) < deadline) {
          yield* registry.retryNow(target);
          yield* Effect.sleep(FAST_RETRY);
        }
      });
    }),
  );
  const presenceAtom = Atom.family((target: EnvironmentId) =>
    Atom.make((get): WakePresence | null => {
      if (!mayBeAsleep(get(presentations).get(target))) return null;
      const found = get(statusAtom(target));
      if (found !== null) {
        const { waker, status } = found;
        if (status.state === "waking") {
          get(fastRetryAtom(target));
          return {
            state: "waking",
            waker,
            startedAt: status.startedAt,
            deadline: status.deadline,
          };
        }
        return {
          state: "failed",
          waker,
          failedAt: status.failedAt ?? status.deadline,
          failure: status.failure ?? null,
        };
      }
      const { waker } = get(choiceAtom(target));
      return waker === null ? null : { state: "asleep", waker };
    }),
  );
  /** Keeps every waking machine retrying even when nothing on screen shows it. */
  const watchAtom = Atom.make((get) => {
    for (const { snapshot } of get(statusesAtom)) {
      for (const status of snapshot.statuses) {
        for (const member of status.members) get(presenceAtom(member));
      }
    }
  }).pipe(Atom.keepAlive, Atom.withLabel("wake:watch"));
  /** Machines this client cannot reach that an online machine can wake. */
  const sleepingAtom = Atom.make((get) => {
    const machines = get(presentations);
    return new Set(
      get(routesAtom).flatMap(({ settings }) =>
        settings.wakeable.filter((id) => mayBeAsleep(machines.get(id))),
      ),
    );
  }).pipe(Atom.withLabel("wake:sleeping"));
  /** Online machines with a link to `target`, any of which can hold its wake setup. */
  const setupHostsAtom = Atom.family((target: EnvironmentId) =>
    Atom.make((get) =>
      get(routesAtom).flatMap((host) =>
        host.connected && host.settings.links.some((link) => link.environmentId === target)
          ? [
              {
                environmentId: host.environmentId,
                label: host.label,
                configured: host.settings.targets.some(
                  (entry) =>
                    entry.target.environmentId === target ||
                    entry.target.alsoWakes.includes(target),
                ),
              },
            ]
          : [],
      ),
    ),
  );

  /** Of the comma-joined `ids`, those this client reaches that take keep-awake leases. */
  const leasableAtom = Atom.family((ids: string) =>
    Atom.make((get) => {
      const machines = get(presentations);
      return ids
        .split(",")
        .filter((id) => {
          const machine = machines.get(id as EnvironmentId);
          return (
            machine?.connection.phase === "connected" &&
            machine.serverConfig?.environment.capabilities.forkWakeLifecycle === true
          );
        })
        .join(",");
    }),
  );
  const leaseAll = (
    registry: AtomRegistry.AtomRegistry,
    ids: string,
    leaseId: string,
    release: boolean,
  ) => {
    for (const environmentId of registry.get(leasableAtom(ids)).split(",")) {
      if (environmentId === "") continue;
      void runAtomCommand(
        registry,
        lease,
        {
          environmentId: environmentId as EnvironmentId,
          input: { leaseId, ...(release ? { release: true } : {}) },
        },
        { reportFailure: false, reportDefect: false },
      );
    }
  };

  /** A send `waker` can hold. An older waker drops a launch it can't decode, stranding the message. */
  const relayableVia = (
    registry: AtomRegistry.AtomRegistry,
    waker: EnvironmentId,
    ...send: Parameters<typeof relayableSend>
  ) => {
    const relayed = relayableSend(...send);
    if (relayed?.launch === undefined) return relayed;
    return registry.get(presentations).get(waker)?.serverConfig?.environment.capabilities
      .forkWakeLifecycle === true
      ? relayed
      : null;
  };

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
    test,
    lease,
    leasableAtom,
    leaseAll,
    relayableVia,
    lastTryAtom: (waker: EnvironmentId, target: EnvironmentId) =>
      lastTryAtom(JSON.stringify([waker, target])),
    presenceAtom,
    sleepingAtom,
    setupHostsAtom,
    watchAtom,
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
