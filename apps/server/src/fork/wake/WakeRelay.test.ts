import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PeerLinkError } from "@t3tools/contracts/peerLink";
import {
  WAKE_DELIVER_ROUTE,
  type WakeRelayEnqueue,
  WakeRelaySnapshot,
} from "@t3tools/contracts/rpc";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../../config.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as EnvironmentWake from "./EnvironmentWake.ts";
import * as WakeRelay from "./WakeRelay.ts";
import { openWakeFile } from "./wakeFile.ts";

const desktop = EnvironmentId.make("desktop");
const waker = EnvironmentId.make("waker");
const send = (id: string): WakeRelayEnqueue => ({
  targetEnvironmentId: desktop,
  command: {
    type: "message.dispatch",
    commandId: CommandId.make(id),
    messageId: MessageId.make(id),
    threadId: ThreadId.make("thread:desktop"),
    createdBy: "user",
    creationSource: "mobile",
    text: id,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  },
});

const waitFor = (
  relay: WakeRelay.WakeRelay["Service"],
  predicate: (row: WakeRelaySnapshot) => boolean,
) => relay.items.pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));

it.effect(
  "owns queued sends through a wake timeout and delivers oldest first when the peer answers",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const awake = yield* Deferred.make<void>();
      const probed = yield* Deferred.make<void>();
      const link = {
        environmentId: desktop,
        label: "desktop",
        urls: [],
        access: "full-access" as const,
        linkedAt: now,
        expiresAt: DateTime.add(now, { days: 2 }),
        lastReachedAt: null,
        lastError: null,
      };
      const requests: string[] = [];
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          expect(new URL(request.url).pathname).toBe(WAKE_DELIVER_ROUTE);
          expect(request.headers.authorization).toBe("Bearer peer-token");
          const body = request.body;
          if (body._tag !== "Uint8Array") throw new Error("Missing message body");
          const json: unknown = JSON.parse(new TextDecoder().decode(body.body));
          if (typeof json !== "object" || json === null || !("commandId" in json))
            throw new Error("Missing command");
          requests.push(String(json.commandId));
          return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
        }),
      );

      yield* Effect.gen(function* () {
        const relay = yield* WakeRelay.WakeRelay;
        const first = send("first");
        const second = send("second");
        const canceled = send("canceled");
        yield* relay.enqueue(first);
        yield* relay.enqueue(first);
        yield* relay.enqueue(second);
        yield* relay.enqueue(canceled);
        yield* relay.cancel(canceled.command.commandId);
        yield* relay.enqueue(canceled);
        yield* Deferred.await(probed);
        yield* TestClock.adjust("6 minutes");
        const waiting = yield* waitFor(
          relay,
          (state) =>
            state.items.length === 2 &&
            state.items.every((item) => item.wakeWindowEndedAt !== null),
        );
        expect(waiting.items.map((item) => item.state.type)).toEqual(["waiting", "waiting"]);
        expect(requests).toEqual([]);

        yield* Deferred.succeed(awake, undefined);
        yield* relay.nudge(desktop);
        yield* waitFor(
          relay,
          (state) => state.closed.filter((row) => row.outcome === "delivered").length === 2,
        );
        expect(requests).toEqual(["first", "second"]);
        yield* relay.enqueue(first);
        expect((yield* waitFor(relay, () => true)).items).toEqual([]);
      }).pipe(
        Effect.provide(
          WakeRelay.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Model a peer switching from unreachable to reachable.
                Layer.mock(PeerLinks.PeerLinks)({
                  disabled: undefined,
                  get: () => Effect.succeedSome(link),
                  resolve: () =>
                    Effect.gen(function* () {
                      yield* Deferred.succeed(probed, undefined);
                      if (!(yield* Deferred.isDone(awake))) {
                        return yield* new PeerLinkError({
                          reason: "unreachable",
                          message: "Sleeping",
                        });
                      }
                      return {
                        link,
                        url: "http://localhost",
                        token: "peer-token",
                        capabilities: { forkWake: true, repositoryIdentity: true },
                      };
                    }),
                }),
                // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Wake succeeds without sending a real packet.
                Layer.mock(EnvironmentWake.EnvironmentWake)({
                  canWake: () => Effect.succeed(true),
                  wake: () => Effect.succeed({ via: waker, sentAt: now }),
                }),
                Layer.succeed(HttpClient.HttpClient, http),
                ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "wake-relay-test-" }),
              ),
            ),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
    }),
);

it.effect("recovers a claimed message and keeps an expired draft for seven days", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const probed = yield* Deferred.make<void>();
    const input = send("retry-after-restart");
    const stored = yield* openWakeFile("wake-relay.json", WakeRelaySnapshot, {
      items: [],
      closed: [],
    });
    yield* stored.change(() =>
      Effect.succeed([
        {
          items: [
            {
              ...input,
              state: { type: "delivering" },
              enqueuedAt: DateTime.subtract(now, { hours: 23, minutes: 59 }),
              lastWakeSentAt: now,
              wakeWindowEndedAt: null,
              deliveryStarted: true,
            },
          ],
          closed: [],
        },
        undefined,
      ]),
    );
    const link = {
      environmentId: desktop,
      label: "desktop",
      urls: [],
      access: "full-access" as const,
      linkedAt: now,
      expiresAt: DateTime.add(now, { days: 2 }),
      lastReachedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const relay = yield* WakeRelay.WakeRelay;
      const waiting = yield* waitFor(
        relay,
        (snapshot) => snapshot.items[0]?.state.type === "waiting",
      );
      expect(waiting.items[0]?.command).toEqual(input.command);
      expect(waiting.items[0]?.deliveryStarted).toBe(true);
      const refused = yield* relay.cancel(input.command.commandId).pipe(Effect.flip);
      expect(refused.reason).toBe("delivering");
      yield* Deferred.await(probed);
      yield* TestClock.adjust("2 minutes");
      const expired = yield* waitFor(
        relay,
        (snapshot) => snapshot.items[0]?.state.type === "failed",
      );
      expect(expired.items[0]).toMatchObject({
        command: input.command,
        state: { type: "failed", reason: "expired" },
      });
      expect(yield* relay.retry(input.command.commandId).pipe(Effect.flip)).toMatchObject({
        reason: "expired",
      });
      yield* relay.enqueue(input);
      const reloaded = yield* openWakeFile("wake-relay.json", WakeRelaySnapshot, {
        items: [],
        closed: [],
      });
      expect((yield* reloaded.read).items).toEqual(expired.items);
      yield* TestClock.adjust("7 days");
      const pruned = yield* waitFor(relay, (snapshot) => snapshot.items.length === 0);
      expect(pruned.closed).toContainEqual(
        expect.objectContaining({ commandId: input.command.commandId, outcome: "expired" }),
      );
      // A client's stale copy can't bring the dropped message back.
      yield* relay.enqueue(input);
      expect((yield* waitFor(relay, () => true)).items).toEqual([]);
    }).pipe(
      Effect.provide(
        WakeRelay.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Leave the peer asleep while the worker recovers and expires the saved message.
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                get: () => Effect.succeedSome(link),
                resolve: () =>
                  Deferred.succeed(probed, undefined).pipe(
                    Effect.andThen(
                      Effect.fail(
                        new PeerLinkError({ reason: "unreachable", message: "Sleeping" }),
                      ),
                    ),
                  ),
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Exercise persistence and recovery without sending wake traffic.
              Layer.mock(EnvironmentWake.EnvironmentWake)({ canWake: () => Effect.succeed(true) }),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("Unexpected HTTP request")),
              ),
            ),
          ),
        ),
      ),
    );
  }).pipe(
    Effect.provide(
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "wake-relay-restart-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("refuses an older client's new-thread send and bounds the queue", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* Effect.gen(function* () {
      const relay = yield* WakeRelay.WakeRelay;
      expect(
        yield* relay.enqueue({ ...send("new-thread"), launch: {} }).pipe(Effect.flip),
      ).toMatchObject({ reason: "invalid-message" });
      for (let index = 0; index < 50; index++) {
        yield* relay.enqueue(send(`message:${index}`));
      }
      yield* relay.enqueue(send("message:0"));
      expect(yield* relay.enqueue(send("overflow")).pipe(Effect.flip)).toMatchObject({
        reason: "queue-full",
      });
      expect((yield* waitFor(relay, () => true)).items).toHaveLength(50);
    }).pipe(
      Effect.provide(
        WakeRelay.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Keep the peer offline while the queue fills.
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                get: () =>
                  Effect.succeedSome({
                    environmentId: desktop,
                    label: "desktop",
                    urls: [],
                    access: "full-access",
                    linkedAt: now,
                    expiresAt: DateTime.add(now, { days: 2 }),
                    lastReachedAt: null,
                    lastError: null,
                  }),
                resolve: () => Effect.never,
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Do not send a real wake packet.
              Layer.mock(EnvironmentWake.EnvironmentWake)({
                canWake: () => Effect.succeed(true),
                wake: () => Effect.succeed({ via: waker, sentAt: now }),
              }),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.never),
              ),
              ServerConfig.ServerConfig.layerTest(process.cwd(), {
                prefix: "wake-relay-limit-",
              }),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }),
);
