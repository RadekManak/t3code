import { type CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  WAKE_DELIVER_ROUTE,
  WakeError,
  WakeRelayCommand,
  WakeRelayDelivery,
  type WakeRelayEnqueue,
  type WakeRelayItem,
  WakeRelaySnapshot,
} from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { API_MAX_BODY_BYTES } from "../../http.ts";
import { LINK_EXPIRES_AT_HEADER } from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { forkParked } from "../../serverActivation.ts";
import { holdingAwake } from "../keepAwake/KeepAwakeHolds.ts";
import * as EnvironmentWake from "./EnvironmentWake.ts";
import { openWakeFile } from "./wakeFile.ts";

const ITEM_LIFETIME = Duration.days(1);
const FAILURE_RETENTION = Duration.days(7);
const SLOW_POLL = Duration.seconds(60);
const MAX_ITEMS_PER_TARGET = 50;
const MAX_ITEMS = 200;
const MAX_CLOSED_ITEMS = 500;
const encodeCommand = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(Schema.Union([WakeRelayDelivery, WakeRelayCommand]))),
);
const encodeDelivery = ({
  command,
  runtimeMode,
  interactionMode,
}: Omit<WakeRelayDelivery, "command"> & { readonly command: WakeRelayCommand }) =>
  encodeCommand(
    runtimeMode === undefined && interactionMode === undefined
      ? command
      : {
          command,
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
          ...(interactionMode === undefined ? {} : { interactionMode }),
        },
  );
type FailureReason = Extract<WakeRelayItem["state"], { type: "failed" }>["reason"];
type ClosureOutcome = WakeRelaySnapshot["closed"][number]["outcome"];

export class WakeRelay extends Context.Service<
  WakeRelay,
  {
    readonly enqueue: (input: WakeRelayEnqueue) => Effect.Effect<void, WakeError>;
    readonly cancel: (commandId: CommandId) => Effect.Effect<void, WakeError>;
    readonly retry: (commandId: CommandId) => Effect.Effect<void, WakeError>;
    readonly nudge: (environmentId: EnvironmentId) => Effect.Effect<void, WakeError>;
    readonly items: Stream.Stream<WakeRelaySnapshot, WakeError>;
  }
>()("t3/fork/wake/WakeRelay") {}

const isExpired = (now: DateTime.Utc, started: DateTime.Utc) =>
  DateTime.toEpochMillis(now) - DateTime.toEpochMillis(started) >= Duration.toMillis(ITEM_LIFETIME);
const pruneClosures = (closed: WakeRelaySnapshot["closed"], now: DateTime.Utc) =>
  closed.filter((entry) => !isExpired(now, entry.at)).slice(-MAX_CLOSED_ITEMS);
const failedItem = (
  item: WakeRelayItem,
  reason: FailureReason,
  failedAt: DateTime.Utc,
): WakeRelayItem => ({ ...item, state: { type: "failed", reason, failedAt } });

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const wake = yield* EnvironmentWake.EnvironmentWake;
  const http = yield* HttpClient.HttpClient;
  const file = yield* openWakeFile("wake-relay.json", WakeRelaySnapshot, { items: [], closed: [] });
  const changed = yield* Queue.sliding<void>(1);
  const poke = Queue.offer(changed, undefined);
  const nextProbes = new Map<EnvironmentId, { at: number; delay: number }>();
  const nudged = new Set<EnvironmentId>();

  const fullLink = Effect.fn("WakeRelay.fullLink")(function* (id: EnvironmentId) {
    if (links.disabled !== undefined) return false;
    const link = yield* links.get(id).pipe(Effect.option);
    if (Option.isNone(link)) return yield* new WakeError({ reason: "storage" });
    const stored = link.value;
    return (
      Option.isSome(stored) &&
      stored.value.access === "full-access" &&
      DateTime.isGreaterThan(stored.value.expiresAt, yield* DateTime.now)
    );
  });

  const enqueue = Effect.fn("WakeRelay.enqueue")(function* ({
    launch,
    ...input
  }: WakeRelayEnqueue) {
    // Older clients relay a new thread's first message, which the target has no thread for.
    if (launch !== undefined) return yield* new WakeError({ reason: "invalid-message" });
    const id = input.command.commandId;
    yield* file.change((current) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const closed = pruneClosures(current.closed, now);
        if (
          current.items.some((item) => item.command.commandId === id) ||
          closed.some((item) => item.commandId === id)
        )
          return [current, undefined];
        if (
          current.items.length >= MAX_ITEMS ||
          current.items.filter((item) => item.targetEnvironmentId === input.targetEnvironmentId)
            .length >= MAX_ITEMS_PER_TARGET
        ) {
          return yield* new WakeError({ reason: "queue-full" });
        }
        const body = yield* encodeDelivery(input).pipe(Effect.option);
        if (Option.isNone(body) || Buffer.byteLength(body.value) > API_MAX_BODY_BYTES) {
          return yield* new WakeError({ reason: "invalid-message" });
        }
        if (!(yield* fullLink(input.targetEnvironmentId)))
          return yield* new WakeError({ reason: "link-unavailable" });
        if (!(yield* wake.canWake(input.targetEnvironmentId)))
          return yield* new WakeError({ reason: "not-configured" });
        const item: WakeRelayItem = {
          ...input,
          enqueuedAt: now,
          lastWakeSentAt: null,
          wakeWindowEndedAt: null,
          deliveryStarted: false,
          state: { type: "waiting" },
        };
        return [{ closed, items: [...current.items, item] }, undefined];
      }),
    );
    yield* poke;
  });

  const closeItem = (
    current: WakeRelaySnapshot,
    commandId: CommandId,
    outcome: ClosureOutcome,
    at: DateTime.Utc,
  ): WakeRelaySnapshot => ({
    items: current.items.filter((item) => item.command.commandId !== commandId),
    closed: [...current.closed, { commandId, at, outcome }].slice(-MAX_CLOSED_ITEMS),
  });

  const cancel = Effect.fn("WakeRelay.cancel")(function* (id: CommandId) {
    const now = yield* DateTime.now;
    yield* file.change((current) => {
      const item = current.items.find((item) => item.command.commandId === id);
      if (item === undefined) {
        const closed = current.closed.find((item) => item.commandId === id);
        if (closed?.outcome === "cancelled" || closed?.outcome === "expired") {
          return Effect.succeed([current, undefined]);
        }
        return Effect.fail(
          new WakeError({ reason: closed === undefined ? "not-found" : "delivering" }),
        );
      }
      if (item.deliveryStarted && item.state.type !== "failed") {
        return Effect.fail(new WakeError({ reason: "delivering" }));
      }
      return Effect.succeed([closeItem(current, id, "cancelled", now), undefined]);
    });
    yield* poke;
  });

  const retry = Effect.fn("WakeRelay.retry")(function* (id: CommandId) {
    const target = yield* file.change((current) =>
      Effect.gen(function* () {
        const item = current.items.find((item) => item.command.commandId === id);
        if (item === undefined) return yield* new WakeError({ reason: "not-found" });
        if (item.state.type === "delivering") return yield* new WakeError({ reason: "delivering" });
        if (isExpired(yield* DateTime.now, item.enqueuedAt)) {
          return yield* new WakeError({ reason: "expired" });
        }
        if (!(yield* fullLink(item.targetEnvironmentId)))
          return yield* new WakeError({ reason: "link-unavailable" });
        if (!(yield* wake.canWake(item.targetEnvironmentId)))
          return yield* new WakeError({ reason: "not-configured" });
        return [
          {
            ...current,
            items: current.items.map((row): WakeRelayItem =>
              row === item
                ? {
                    ...row,
                    state: { type: "waiting" },
                    lastWakeSentAt: null,
                    wakeWindowEndedAt: null,
                  }
                : row,
            ),
          },
          item.targetEnvironmentId,
        ];
      }),
    );
    nextProbes.delete(target);
    yield* poke;
  });

  const nudge = Effect.fn("WakeRelay.nudge")(function* (id: EnvironmentId) {
    const { items } = yield* file.read;
    if (items.some((item) => item.targetEnvironmentId === id && item.state.type !== "failed")) {
      nudged.add(id);
      yield* poke;
    }
  });

  const updateItems = (
    ids: ReadonlySet<CommandId>,
    update: (item: WakeRelayItem) => WakeRelayItem,
  ) =>
    file.change((current) => {
      const items = current.items.map((item) =>
        ids.has(item.command.commandId) ? update(item) : item,
      );
      return Effect.succeed([
        items.some((item, index) => item !== current.items[index])
          ? { ...current, items }
          : current,
        undefined,
      ]);
    });

  const fail = (ids: ReadonlySet<CommandId>, reason: FailureReason) =>
    DateTime.now.pipe(
      Effect.flatMap((now) => updateItems(ids, (item) => failedItem(item, reason, now))),
    );

  const deliver = Effect.fn("WakeRelay.deliver")(function* (
    peer: PeerLinks.ResolvedPeerLink,
    id: CommandId,
  ) {
    const now = yield* DateTime.now;
    const claimed = yield* file.change((current) => {
      const item = current.items.find((item) => item.command.commandId === id);
      if (item === undefined || item.state.type === "failed")
        return Effect.succeed([current, null]);
      if (isExpired(now, item.enqueuedAt)) {
        const items = current.items.map((row) =>
          row === item ? failedItem(item, "expired", now) : row,
        );
        return Effect.succeed([{ ...current, items }, null]);
      }
      if (item.state.type === "delivering") return Effect.succeed([current, item]);
      const next: WakeRelayItem = { ...item, state: { type: "delivering" }, deliveryStarted: true };
      return Effect.succeed([
        { ...current, items: current.items.map((row) => (row === item ? next : row)) },
        next,
      ]);
    });
    if (claimed === null) return true;
    const body = yield* encodeDelivery(claimed).pipe(Effect.option);
    if (Option.isNone(body)) {
      yield* fail(new Set([id]), "rejected");
      return true;
    }
    const response = yield* http
      .execute(
        HttpClientRequest.post(new URL(WAKE_DELIVER_ROUTE, peer.url)).pipe(
          HttpClientRequest.bearerToken(peer.token),
          HttpClientRequest.bodyText(body.value, "application/json"),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout(PeerLinks.probeTimeout(peer.url)),
        Effect.option,
      );
    const returnToWaiting = updateItems(new Set([id]), (item) => ({
      ...item,
      state: { type: "waiting" },
    })).pipe(Effect.as(false));
    if (Option.isNone(response)) return yield* returnToWaiting;
    const { status, headers } = response.value;
    if (status === 204) {
      const expiresAt = headers[LINK_EXPIRES_AT_HEADER];
      if (expiresAt !== undefined) {
        yield* Option.match(DateTime.make(expiresAt), {
          onNone: () => Effect.void,
          onSome: (expiry) => links.recordExpiry(claimed.targetEnvironmentId, expiry),
        });
      }
      const now = yield* DateTime.now;
      yield* file.change((current) =>
        Effect.succeed([closeItem(current, id, "delivered", now), undefined]),
      );
      return true;
    }
    if (
      status === 401 ||
      status === 403 ||
      status === 400 ||
      status === 404 ||
      status === 413 ||
      status === 422
    ) {
      yield* fail(
        new Set([id]),
        status === 401 || status === 403 ? "link-unavailable" : "rejected",
      );
      return true;
    }
    return yield* returnToWaiting;
  });

  const processTarget = Effect.fn("WakeRelay.processTarget")(function* (
    target: EnvironmentId,
    items: readonly WakeRelayItem[],
    now: DateTime.Utc,
  ) {
    const forceProbe = nudged.delete(target);
    const ids = new Set(items.map((item) => item.command.commandId));
    if (!(yield* fullLink(target))) {
      yield* fail(ids, "link-unavailable");
      return;
    }
    const fresh = new Set(
      items.flatMap((item) =>
        item.lastWakeSentAt === null && item.wakeWindowEndedAt === null
          ? [item.command.commandId]
          : [],
      ),
    );
    const milliseconds = DateTime.toEpochMillis(now);
    if (!forceProbe && fresh.size === 0 && (nextProbes.get(target)?.at ?? 0) > milliseconds) return;

    const peer = yield* links.resolve(target).pipe(Effect.result);
    if (peer._tag === "Success") {
      if (
        peer.success.link.access !== "full-access" ||
        peer.success.capabilities.forkWake !== true
      ) {
        yield* fail(ids, "rejected");
        return;
      }
      const resolved = peer.success;
      const complete = yield* Effect.gen(function* () {
        for (const id of ids) {
          if (!(yield* deliver(resolved, id))) return false;
        }
        return true;
      }).pipe(holdingAwake(`wake-relay:${target}`));
      if (complete) return;
    } else if (peer.failure.reason === "unreachable" && fresh.size > 0) {
      const receipt = yield* wake.wake(target).pipe(Effect.option);
      yield* updateItems(fresh, (item) =>
        Option.isSome(receipt)
          ? { ...item, lastWakeSentAt: receipt.value.sentAt }
          : { ...item, wakeWindowEndedAt: now },
      );
    } else if (peer.failure.reason !== "unreachable" && peer.failure.reason !== "storage") {
      yield* fail(ids, "link-unavailable");
      return;
    }
    const checkedAt = yield* DateTime.now;
    const state = yield* file.read;
    const windowEnded = new Set(
      state.items.flatMap((item) =>
        ids.has(item.command.commandId) &&
        item.lastWakeSentAt !== null &&
        item.wakeWindowEndedAt === null &&
        DateTime.toEpochMillis(checkedAt) - DateTime.toEpochMillis(item.lastWakeSentAt) >=
          Duration.toMillis(EnvironmentWake.WAKE_WINDOW)
          ? [item.command.commandId]
          : [],
      ),
    );
    yield* updateItems(windowEnded, (item) => ({ ...item, wakeWindowEndedAt: checkedAt }));
    const active = state.items.some(
      (item) =>
        ids.has(item.command.commandId) &&
        item.lastWakeSentAt !== null &&
        item.wakeWindowEndedAt === null &&
        !windowEnded.has(item.command.commandId),
    );
    const prior = fresh.size > 0 ? 1000 : (nextProbes.get(target)?.delay ?? 1000);
    const delay = active ? Math.min(prior * 2, 10_000) : Duration.toMillis(SLOW_POLL);
    nextProbes.set(target, { at: DateTime.toEpochMillis(checkedAt) + delay, delay });
  });

  const recover = file.change((current) => {
    const items = current.items.map((item): WakeRelayItem =>
      item.state.type === "delivering" ? { ...item, state: { type: "waiting" } } : item,
    );
    return Effect.succeed([
      items.some((item, i) => item !== current.items[i]) ? { ...current, items } : current,
      undefined,
    ]);
  });

  const tick = Effect.fn("WakeRelay.tick")(function* () {
    const now = yield* DateTime.now;
    const snapshot = yield* file.change((current) => {
      const pruned: WakeRelaySnapshot["closed"][number][] = [];
      const items = current.items.flatMap((item) => {
        if (item.state.type !== "failed") {
          return [isExpired(now, item.enqueuedAt) ? failedItem(item, "expired", now) : item];
        }
        const failedAt = item.state.failedAt;
        if (failedAt === undefined) return [failedItem(item, item.state.reason, now)];
        if (
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(failedAt) <
          Duration.toMillis(FAILURE_RETENTION)
        )
          return [item];
        // A closure keeps a client's stale copy from enqueueing the dropped item again.
        pruned.push({ commandId: item.command.commandId, at: now, outcome: "expired" });
        return [];
      });
      const kept = pruneClosures(current.closed, now);
      const closed = pruned.length === 0 ? kept : [...kept, ...pruned].slice(-MAX_CLOSED_ITEMS);
      const next =
        closed.length === current.closed.length &&
        items.length === current.items.length &&
        items.every((item, index) => item === current.items[index])
          ? current
          : { closed, items };
      return Effect.succeed([next, next]);
    });
    const targets = new Map<EnvironmentId, WakeRelayItem[]>();
    for (const item of snapshot.items) {
      if (item.state.type === "failed") continue;
      const group = targets.get(item.targetEnvironmentId);
      if (group === undefined) targets.set(item.targetEnvironmentId, [item]);
      else group.push(item);
    }
    for (const target of nextProbes.keys()) {
      if (!targets.has(target)) nextProbes.delete(target);
    }
    for (const target of nudged) {
      if (!targets.has(target)) nudged.delete(target);
    }
    yield* Effect.forEach(
      targets,
      ([target, items]) => processTarget(target, items, now).pipe(Effect.ignore),
      {
        concurrency: 8,
        discard: true,
      },
    );
    const after = DateTime.toEpochMillis(yield* DateTime.now);
    const { items } = yield* file.read;
    let next = Infinity;
    for (const item of items) {
      if (item.state.type === "failed") {
        const failedAt = item.state.failedAt ?? now;
        next = Math.min(
          next,
          DateTime.toEpochMillis(failedAt) + Duration.toMillis(FAILURE_RETENTION),
        );
      } else {
        next = Math.min(
          next,
          nextProbes.get(item.targetEnvironmentId)?.at ?? after + Duration.toMillis(SLOW_POLL),
          DateTime.toEpochMillis(item.enqueuedAt) + Duration.toMillis(ITEM_LIFETIME),
        );
      }
    }
    return next === Infinity ? null : Duration.millis(Math.max(100, next - after));
  });

  const worker = Effect.gen(function* () {
    yield* recover.pipe(Effect.ignore);
    for (;;) {
      const delay = yield* tick().pipe(Effect.orElseSucceed(() => SLOW_POLL));
      if (delay === null) yield* Queue.take(changed);
      else
        yield* Queue.take(changed).pipe(
          Effect.timeoutOrElse({ duration: delay, orElse: () => Effect.void }),
        );
    }
  });

  yield* forkParked(worker);
  return WakeRelay.of({ enqueue, cancel, retry, nudge, items: file.changes });
});

export const layer = Layer.effect(WakeRelay, make);
