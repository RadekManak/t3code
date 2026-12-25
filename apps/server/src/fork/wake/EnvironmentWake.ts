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
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { boundWakeAdapters } from "./wakeAdapters.ts";
import { openWakeFile } from "./wakeFile.ts";
import { sendWakeMethod } from "./wakeMethod.ts";

export const WAKE_WINDOW = Duration.minutes(5);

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
    readonly info: (environmentId: EnvironmentId) => Effect.Effect<WakeInfo, WakeError>;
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
    return {
      targets,
      wakeable: wakeableLinks.map((link) => link.environmentId),
      relayable: wakeableLinks.flatMap((link) =>
        link.access === "full-access" ? [link.environmentId] : [],
      ),
      links: links.disabled === undefined ? Option.getOrElse(named, () => []) : [],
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
  });

  const remove = Effect.fn("EnvironmentWake.remove")(function* (id: EnvironmentId) {
    yield* file.change((current) => {
      const targets = current.targets.filter((target) => target.environmentId !== id);
      return Effect.succeed([
        targets.length < current.targets.length ? { ...current, targets } : current,
        undefined,
      ]);
    });
  });

  const info = Effect.fn("EnvironmentWake.info")(function* (id: EnvironmentId) {
    if ((yield* activeLink(id)) === null) {
      return boundWakeAdapters((yield* file.read).adapters[id]);
    }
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
    if (Option.isNone(refreshed)) return boundWakeAdapters((yield* file.read).adapters[id]);
    yield* file.change((current) =>
      Effect.succeed([
        { ...current, adapters: { ...current.adapters, [id]: refreshed.value } },
        undefined,
      ]),
    );
    return refreshed.value;
  });

  const canWake = Effect.fn("EnvironmentWake.canWake")(function* (id: EnvironmentId) {
    const target = (yield* file.read).targets.find((row) => affects(row, id));
    return (
      target !== undefined &&
      (yield* activeLink(target.environmentId)) !== null &&
      (id === target.environmentId || (yield* activeLink(id)) !== null)
    );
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
        const send = runMethod(target.method).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.andThen(DateTime.now),
          Effect.map((sentAt) => ({ sentAt, via })),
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

  return EnvironmentWake.of({ list: list(), save, remove, info, canWake, wake, wakeAndWait });
});

export const layer = Layer.effect(EnvironmentWake, make);
