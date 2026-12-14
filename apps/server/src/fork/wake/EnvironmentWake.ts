import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import {
  WAKE_INFO_ROUTE,
  WakeError,
  WakeInfo,
  type WakeReceipt,
  WakeStoredInfo,
  WakeStoredTarget,
  type WakeTarget,
  type WakeTargets,
  type WakeStatus,
  WakeStatusSnapshot,
  type WakeTry,
} from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { forkParked } from "../../serverActivation.ts";
import { holdingAwake } from "../keepAwake/KeepAwakeHolds.ts";
import { boundWakeAdapters } from "./wakeAdapters.ts";
import { openWakeFile } from "./wakeFile.ts";
import { sendWakeMethod } from "./wakeMethod.ts";

/** How long a woken machine has to answer before the wake counts as failed. */
export const WAKE_WINDOW = Duration.minutes(3);
/** How often the waker checks whether a machine it woke answers yet. */
const WAKE_PROBE_INTERVAL = Duration.seconds(3);
const FAILURE_RETENTION = Duration.hours(1);
/** A link that answered a call this recently is awake, so asking it for adapters wakes nothing. */
const RECENTLY_REACHED = Duration.minutes(2);
const ADAPTER_CHECK = Duration.minutes(1);

const WakeConfig = Schema.Struct({
  targets: Schema.Array(WakeStoredTarget),
  adapters: Schema.Record(Schema.String, WakeStoredInfo),
});

export class EnvironmentWake extends Context.Service<
  EnvironmentWake,
  {
    readonly list: Effect.Effect<WakeTargets, WakeError>;
    readonly save: (target: WakeTarget) => Effect.Effect<void, WakeError>;
    readonly remove: (environmentId: EnvironmentId) => Effect.Effect<void, WakeError>;
    readonly info: (
      environmentId: EnvironmentId,
      options?: { readonly live?: boolean },
    ) => Effect.Effect<WakeInfo, WakeError>;
    /** Runs a draft method now, bypassing the repeat guard, and reports what happened. */
    readonly test: (target: WakeTarget) => Effect.Effect<WakeTry, WakeError>;
    readonly status: Stream.Stream<WakeStatusSnapshot>;
    readonly canWake: (environmentId: EnvironmentId) => Effect.Effect<boolean, WakeError>;
    readonly wake: (environmentId: EnvironmentId) => Effect.Effect<WakeReceipt, WakeError>;
    readonly wakeAndWait: (
      environmentId: EnvironmentId,
      options?: { readonly timeout: Duration.Input },
    ) => Effect.Effect<PeerLinks.ResolvedPeerLink, WakeError | PeerLinkError>;
  }
>()("t3/fork/wake/EnvironmentWake") {}

export const wakeMethodRunner = Context.Reference<typeof sendWakeMethod>(
  "t3/fork/wake/WakeMethodRunner",
  { defaultValue: () => sendWakeMethod },
);

const affected = (target: WakeTarget) => [target.environmentId, ...target.alsoWakes];
const affects = (target: WakeTarget, id: EnvironmentId) =>
  id === target.environmentId || target.alsoWakes.includes(id);
const readInfo = HttpClientResponse.schemaBodyJson(Schema.toCodecJson(WakeInfo));
const linkUnavailable = () => new WakeError({ reason: "link-unavailable" });
const wakeRateWindowMs = Duration.toMillis(Duration.hours(1));
const maxWakesPerHour = 10;

interface WakeProgress {
  readonly status: WakeStatus;
  /** Members that have not answered yet; each leaves the status as it answers. */
  readonly pending: ReadonlySet<EnvironmentId>;
}

const wakeTry = (error: WakeError, at: DateTime.Utc): WakeTry => ({
  at,
  ok: false,
  failure: error.failure ?? (error.reason === "send-failed" ? "send-failed" : "spawn"),
  ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }),
  ...(error.detail === undefined ? {} : { detail: error.detail }),
  ...(error.stderrTail === undefined || error.stderrTail === ""
    ? {}
    : { output: error.stderrTail }),
});

interface WakeAttempt {
  completedAt: number | null;
  readonly receipt: Deferred.Deferred<WakeReceipt, WakeError>;
}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const http = yield* HttpClient.HttpClient;
  const serverScope = yield* Scope.Scope;
  const runMethod = yield* wakeMethodRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const file = yield* openWakeFile("wake-targets.json", WakeConfig, { targets: [], adapters: {} });
  const wakeLock = yield* Semaphore.make(1);
  const attempts = new Map<EnvironmentId, WakeAttempt>();
  const wakeHistory = new Map<EnvironmentId, readonly number[]>();
  const progress = new Map<EnvironmentId, WakeProgress>();
  const tries = new Map<EnvironmentId, WakeTry>();
  const adaptersFetchedAt = new Map<EnvironmentId, number>();
  const statusRef = yield* SubscriptionRef.make<WakeStatusSnapshot>({ statuses: [], tries: [] });

  const publish = Effect.suspend(() =>
    SubscriptionRef.set(statusRef, {
      statuses: [...progress.values()].map((entry) => entry.status),
      tries: [...tries].map(([environmentId, last]) => ({ environmentId, last })),
    }),
  );

  const activeLink = Effect.fn("EnvironmentWake.activeLink")(function* (id: EnvironmentId) {
    if (links.disabled !== undefined) return null;
    const link = yield* links.get(id).pipe(Effect.option);
    if (Option.isNone(link)) return yield* new WakeError({ reason: "storage" });
    const stored = link.value;
    return Option.isSome(stored) &&
      DateTime.isGreaterThan(stored.value.expiresAt, yield* DateTime.now)
      ? stored.value
      : null;
  });

  const list = Effect.fn("EnvironmentWake.list")(function* () {
    const config = yield* file.read;
    const targets = yield* Effect.forEach(config.targets, (target) =>
      activeLink(target.environmentId).pipe(
        Effect.map((link) => ({
          target,
          linked: link !== null,
          adapters: boundWakeAdapters(config.adapters[target.environmentId]),
        })),
      ),
    );
    const wakeableLinks = (yield* Effect.forEach(targets, (row) =>
      row.linked ? Effect.forEach(affected(row.target), activeLink) : Effect.succeed([]),
    ))
      .flat()
      .filter((link) => link !== null);
    const named = yield* links.names.pipe(Effect.option);
    const known = links.disabled === undefined ? Option.getOrElse(named, () => []) : [];
    return {
      adapters: Object.fromEntries(
        known.flatMap((link) => {
          const adapters = boundWakeAdapters(config.adapters[link.environmentId]);
          return adapters.length > 0 ? [[link.environmentId, adapters]] : [];
        }),
      ),
      targets,
      wakeable: wakeableLinks.map((link) => link.environmentId),
      relayable: wakeableLinks.flatMap((link) =>
        link.access === "full-access" ? [link.environmentId] : [],
      ),
      links: known,
    };
  });

  const save = Effect.fn("EnvironmentWake.save")(function* (target: WakeTarget) {
    const ids = new Set(affected(target));
    if (ids.size !== 1 + target.alsoWakes.length)
      return yield* new WakeError({ reason: "overlap" });
    yield* file.change((current) =>
      Effect.gen(function* () {
        const saved = current.targets.find((row) => row.environmentId === target.environmentId);
        const otherTargets = current.targets.filter((row) => row !== saved);
        if (otherTargets.some((row) => affected(row).some((id) => ids.has(id)))) {
          return yield* new WakeError({ reason: "overlap" });
        }
        for (const id of ids) {
          if ((saved === undefined || !affects(saved, id)) && (yield* activeLink(id)) === null) {
            return yield* linkUnavailable();
          }
        }
        return [{ ...current, targets: [...otherTargets, target] }, undefined];
      }),
    );
    const previous = progress.get(target.environmentId);
    if (previous === undefined) return;
    // A failure describes the old setup; a wake under way keeps watching the new group's members.
    const members = affected(target).filter((id) => previous.pending.has(id));
    if (previous.status.state === "failed" || members.length === 0) {
      progress.delete(target.environmentId);
    } else {
      const entry: WakeProgress = {
        status: { ...previous.status, members },
        pending: new Set(members),
      };
      progress.set(target.environmentId, entry);
      yield* watch(target.environmentId, entry).pipe(Effect.forkIn(serverScope));
    }
    yield* publish;
  });

  const remove = Effect.fn("EnvironmentWake.remove")(function* (id: EnvironmentId) {
    yield* file.change((current) => {
      const targets = current.targets.filter((target) => target.environmentId !== id);
      return Effect.succeed([
        targets.length < current.targets.length ? { ...current, targets } : current,
        undefined,
      ]);
    });
    const hadProgress = progress.delete(id);
    if (tries.delete(id) || hadProgress) yield* publish;
  });

  const cached = (id: EnvironmentId) =>
    file.read.pipe(Effect.map((config) => boundWakeAdapters(config.adapters[id])));

  /** Whether the link answered a call lately and has not been asked for adapters since. */
  const reachedSinceFetch = Effect.fn("EnvironmentWake.reachedSinceFetch")(function* (
    id: EnvironmentId,
  ) {
    const link = yield* activeLink(id);
    if (link === null || link.lastError !== null) return false;
    const reached = DateTime.toEpochMillis(link.lastReachedAt ?? link.linkedAt);
    const now = yield* Clock.currentTimeMillis;
    return (
      now - reached < Duration.toMillis(RECENTLY_REACHED) &&
      reached > (adaptersFetchedAt.get(id) ?? 0)
    );
  });

  // Asks the machine itself, so only for one known to be awake: traffic wakes some network cards.
  const fetchAdapters = Effect.fn("EnvironmentWake.fetchAdapters")(function* (id: EnvironmentId) {
    adaptersFetchedAt.set(id, yield* Clock.currentTimeMillis);
    const refreshed = yield* Effect.gen(function* () {
      const peer = yield* links.resolve(id);
      if (peer.capabilities.forkWake !== true)
        return yield* new WakeError({ reason: "link-unavailable" });
      const response = yield* http
        .execute(
          HttpClientRequest.get(new URL(WAKE_INFO_ROUTE, peer.url)).pipe(
            HttpClientRequest.bearerToken(peer.token),
          ),
        )
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
      if (response.status !== 200) return yield* new WakeError({ reason: "link-unavailable" });
      return yield* readInfo(response);
    }).pipe(Effect.timeout(Duration.seconds(25)), Effect.option);
    if (Option.isNone(refreshed)) return yield* cached(id);
    yield* file.change((current) =>
      Effect.succeed([
        JSON.stringify(current.adapters[id]) === JSON.stringify(refreshed.value)
          ? current
          : { ...current, adapters: { ...current.adapters, [id]: refreshed.value } },
        undefined,
      ]),
    );
    return refreshed.value;
  });

  const info = Effect.fn("EnvironmentWake.info")(function* (
    id: EnvironmentId,
    options?: { readonly live?: boolean },
  ) {
    if ((yield* activeLink(id)) === null) return yield* cached(id);
    return options?.live === true || (yield* reachedSinceFetch(id))
      ? yield* fetchAdapters(id)
      : yield* cached(id);
  });

  const canWake = Effect.fn("EnvironmentWake.canWake")(function* (id: EnvironmentId) {
    const target = (yield* file.read).targets.find((row) => affects(row, id));
    return (
      target !== undefined &&
      (yield* activeLink(target.environmentId)) !== null &&
      (id === target.environmentId || (yield* activeLink(id)) !== null)
    );
  });

  const answers = (id: EnvironmentId) =>
    links
      .resolve(id)
      .pipe(Effect.timeout(Duration.seconds(15)), Effect.option, Effect.map(Option.isSome));

  // Not probed: traffic can wake some sleeping network cards. Clients hide it once the machine answers.
  const expireFailure = Effect.fn("EnvironmentWake.expireFailure")(function* (
    root: EnvironmentId,
    failed: WakeProgress,
  ) {
    yield* Effect.sleep(FAILURE_RETENTION);
    if (progress.get(root) !== failed) return;
    progress.delete(root);
    yield* publish;
  });

  const watch = Effect.fn("EnvironmentWake.watch")(
    function* (root: EnvironmentId, started: WakeProgress) {
      const deadline = DateTime.toEpochMillis(started.status.deadline);
      let entry = started;
      while (progress.get(root) === entry) {
        const waiting = [...entry.pending];
        const answered = yield* Effect.forEach(waiting, answers, { concurrency: "unbounded" });
        if (progress.get(root) !== entry) return;
        const woke = waiting.filter((_, index) => answered[index]);
        if (woke.length > 0) {
          const pending = new Set(waiting.filter((_, index) => !answered[index]));
          if (pending.size === 0) progress.delete(root);
          else {
            entry = {
              pending,
              status: {
                ...entry.status,
                members: entry.status.members.filter((id) => pending.has(id)),
              },
            };
            progress.set(root, entry);
          }
          yield* publish;
          yield* Effect.forEach(
            woke,
            (id) => fetchAdapters(id).pipe(Effect.ignore, Effect.forkIn(serverScope)),
            { discard: true },
          );
          if (pending.size === 0) return;
          continue;
        }
        const now = yield* DateTime.now;
        if (DateTime.toEpochMillis(now) >= deadline) {
          const failed: WakeProgress = {
            ...entry,
            status: { ...entry.status, state: "failed", failedAt: now },
          };
          progress.set(root, failed);
          yield* publish;
          yield* expireFailure(root, failed).pipe(Effect.forkIn(serverScope));
          return;
        }
        yield* Effect.sleep(WAKE_PROBE_INTERVAL);
      }
    },
    (effect, root) => holdingAwake(`wake:${root}`)(effect),
  );

  const startWaking = Effect.fn("EnvironmentWake.startWaking")(function* (target: WakeTarget) {
    if (progress.get(target.environmentId)?.status.state === "waking") return;
    // A member with no link could never answer, so it would hold the whole group to failure.
    const members = yield* Effect.filter(affected(target), (id) =>
      id === target.environmentId
        ? Effect.succeed(true)
        : activeLink(id).pipe(Effect.map((link) => link !== null)),
    );
    const now = yield* DateTime.now;
    const entry: WakeProgress = {
      pending: new Set(members),
      status: {
        environmentId: target.environmentId,
        members,
        state: "waking",
        startedAt: now,
        deadline: DateTime.add(now, { milliseconds: Duration.toMillis(WAKE_WINDOW) }),
      },
    };
    progress.set(target.environmentId, entry);
    yield* publish;
    yield* watch(target.environmentId, entry).pipe(Effect.forkIn(serverScope));
  });

  const markFailed = Effect.fn("EnvironmentWake.markFailed")(function* (
    target: WakeTarget,
    failure: WakeTry,
  ) {
    const members = affected(target);
    const failed: WakeProgress = {
      pending: new Set(members),
      status: {
        environmentId: target.environmentId,
        members,
        state: "failed",
        startedAt: failure.at,
        deadline: failure.at,
        failedAt: failure.at,
        failure,
      },
    };
    progress.set(target.environmentId, failed);
    yield* publish;
    yield* expireFailure(target.environmentId, failed).pipe(Effect.forkIn(serverScope));
  });

  /** Runs the method once and records the try, which both Test and a real wake report. */
  const runTarget = (target: WakeTarget) =>
    runMethod(target.method).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.result,
      Effect.flatMap((result) =>
        Effect.gen(function* () {
          const at = yield* DateTime.now;
          const last: WakeTry =
            result._tag === "Failure"
              ? wakeTry(result.failure, at)
              : {
                  at,
                  ok: true,
                  ...(result.success.output === undefined ? {} : { output: result.success.output }),
                };
          tries.set(target.environmentId, last);
          yield* publish;
          return { last, failure: result._tag === "Failure" ? result.failure : undefined };
        }),
      ),
    );

  const test = Effect.fn("EnvironmentWake.test")(function* (target: WakeTarget) {
    if ((yield* activeLink(target.environmentId)) === null) return yield* linkUnavailable();
    const { last } = yield* runTarget(target);
    if (last.ok) yield* startWaking(target);
    return last;
  });

  const wake = Effect.fn("EnvironmentWake.wake")(function* (id: EnvironmentId) {
    const target = (yield* file.read).targets.find((row) => affects(row, id));
    if (target === undefined) return yield* new WakeError({ reason: "not-configured" });
    if (
      (yield* activeLink(target.environmentId)) === null ||
      (id !== target.environmentId && (yield* activeLink(id)) === null)
    ) {
      return yield* linkUnavailable();
    }
    const via = yield* environment.getEnvironmentId;
    const receipt = yield* wakeLock.withPermit(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const [key, attempt] of attempts) {
          if (attempt.completedAt !== null && now - attempt.completedAt >= 30_000)
            attempts.delete(key);
        }
        // A repeat within the guard shares the first send and its wake window.
        const previous = attempts.get(target.environmentId);
        if (previous !== undefined) return previous.receipt;
        const cutoff = now - wakeRateWindowMs;
        for (const [key, history] of wakeHistory) {
          if ((history.at(-1) ?? 0) <= cutoff) wakeHistory.delete(key);
        }
        const recent = (wakeHistory.get(target.environmentId) ?? []).filter(
          (time) => time > cutoff,
        );
        if (recent.length >= maxWakesPerHour) {
          return yield* new WakeError({ reason: "rate-limited" });
        }
        wakeHistory.set(target.environmentId, [...recent, now]);
        const receipt = yield* Deferred.make<WakeReceipt, WakeError>();
        const attempt: WakeAttempt = { completedAt: null, receipt };
        attempts.set(target.environmentId, attempt);
        const send = runTarget(target).pipe(
          Effect.flatMap(({ last, failure }) =>
            failure === undefined
              ? startWaking(target).pipe(Effect.as({ sentAt: last.at, via }))
              : markFailed(target, last).pipe(Effect.andThen(Effect.fail(failure))),
          ),
          Effect.ensuring(
            Clock.currentTimeMillis.pipe(
              Effect.map((time) => {
                attempt.completedAt = time;
              }),
            ),
          ),
        );
        yield* Deferred.complete(receipt, send).pipe(
          Effect.interruptible,
          Effect.forkIn(serverScope, { startImmediately: true }),
        );
        return receipt;
      }).pipe(Effect.uninterruptible),
    );
    return yield* Deferred.await(receipt);
  });

  const wakeAndWait = Effect.fn("EnvironmentWake.wakeAndWait")(function* (
    id: EnvironmentId,
    options?: { readonly timeout: Duration.Input },
  ) {
    return yield* Effect.gen(function* () {
      yield* wake(id);
      let seconds = 2;
      for (;;) {
        const result = yield* links.resolve(id).pipe(Effect.result);
        if (result._tag === "Success") return result.success;
        if (result.failure.reason !== "unreachable") return yield* result.failure;
        yield* Effect.sleep(Duration.seconds(seconds));
        seconds = Math.min(10, seconds * 2);
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: options?.timeout ?? WAKE_WINDOW,
        orElse: () => Effect.fail(new WakeError({ reason: "timeout" })),
      }),
    );
  });

  // Learns adapters while a machine is awake: after a call to it succeeds, or once it is linked.
  const refreshReached = Effect.gen(function* () {
    const named = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(
      named,
      ({ environmentId }) =>
        reachedSinceFetch(environmentId).pipe(
          Effect.flatMap((reached) => (reached ? fetchAdapters(environmentId) : Effect.void)),
          Effect.ignore,
        ),
      { discard: true },
    );
  });
  if (links.disabled === undefined) {
    yield* forkParked(
      refreshReached.pipe(Effect.andThen(Effect.sleep(ADAPTER_CHECK)), Effect.forever),
    );
  }

  return EnvironmentWake.of({
    list: list(),
    save,
    remove,
    info,
    test,
    status: SubscriptionRef.changes(statusRef),
    canWake,
    wake,
    wakeAndWait,
  });
});

export const layer = Layer.effect(EnvironmentWake, make);
