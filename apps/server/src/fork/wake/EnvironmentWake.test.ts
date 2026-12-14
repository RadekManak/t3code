import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type PeerLink, PeerLinkError } from "@t3tools/contracts/peerLink";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as EnvironmentWake from "./EnvironmentWake.ts";

const desktop = EnvironmentId.make("desktop");
const wsl = EnvironmentId.make("wsl");
const waker = EnvironmentId.make("waker");

it.effect("deduplicates concurrent and recent wakes of either environment on one machine", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const wslLinked = yield* Ref.make(true);
    const now = yield* DateTime.now;
    const link = (environmentId: EnvironmentId): PeerLink => ({
      environmentId,
      label: environmentId,
      urls: [],
      access: "full-access",
      linkedAt: now,
      expiresAt: DateTime.add(now, { days: 1 }),
      lastReachedAt: null,
      lastError: null,
    });

    yield* Effect.gen(function* () {
      const wake = yield* EnvironmentWake.EnvironmentWake;
      yield* wake.save({
        environmentId: desktop,
        alsoWakes: [wsl],
        method: { type: "command", argv: ["etherwake"] },
      });
      const receipts = yield* Effect.all([wake.wake(desktop), wake.wake(wsl)], {
        concurrency: "unbounded",
      });
      expect(receipts[0]).toEqual(receipts[1]);
      expect(yield* wake.wake(wsl)).toEqual(receipts[0]);
      expect(yield* Ref.get(attempts)).toBe(1);

      yield* TestClock.adjust("31 seconds");
      const next = yield* wake.wake(wsl);
      expect(DateTime.toEpochMillis(next.sentAt)).toBeGreaterThan(
        DateTime.toEpochMillis(receipts[0].sentAt),
      );
      expect(yield* Ref.get(attempts)).toBe(2);

      const overlap = yield* wake
        .save({
          environmentId: wsl,
          alsoWakes: [],
          method: { type: "command", argv: ["etherwake"] },
        })
        .pipe(Effect.flip);
      expect(overlap.reason).toBe("overlap");

      for (let index = 0; index < 8; index++) {
        yield* TestClock.adjust("31 seconds");
        yield* wake.wake(desktop);
      }
      yield* TestClock.adjust("31 seconds");
      expect(yield* wake.wake(wsl).pipe(Effect.flip)).toMatchObject({ reason: "rate-limited" });
      expect(yield* Ref.get(attempts)).toBe(10);
      yield* TestClock.adjust("1 hour");
      yield* wake.wake(desktop);
      expect(yield* Ref.get(attempts)).toBe(11);

      yield* Ref.set(wslLinked, false);
      const target = {
        environmentId: desktop,
        alsoWakes: [wsl],
        method: { type: "command", argv: ["etherwake"] },
      } as const;
      yield* wake.save(target);
      yield* wake.save({ ...target, alsoWakes: [] });
      expect(yield* wake.save(target).pipe(Effect.flip)).toMatchObject({
        reason: "link-unavailable",
      });
    }).pipe(
      Effect.provide(
        EnvironmentWake.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Model two links without starting external peer servers.
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                get: (id) =>
                  Ref.get(wslLinked).pipe(
                    Effect.map((linked) =>
                      id === wsl && !linked ? Option.none() : Option.some(link(id)),
                    ),
                  ),
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The test supplies the waker identity.
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(waker),
              }),
              ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "wake-test-" }),
              FetchHttpClient.layer,
              Layer.succeed(EnvironmentWake.wakeMethodRunner, () =>
                Ref.update(attempts, (count) => count + 1).pipe(Effect.as({})),
              ),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }),
);

it.effect("keeps each machine of a wake group waking until it answers itself", () =>
  Effect.gen(function* () {
    const awake = new Set<EnvironmentId>();
    const now = yield* DateTime.now;
    const link = (environmentId: EnvironmentId): PeerLink => ({
      environmentId,
      label: environmentId,
      urls: [],
      access: "full-access",
      linkedAt: DateTime.subtract(now, { hours: 1 }),
      expiresAt: DateTime.add(now, { days: 1 }),
      lastReachedAt: null,
      lastError: null,
    });

    yield* Effect.gen(function* () {
      const wake = yield* EnvironmentWake.EnvironmentWake;
      const statuses = Stream.runHead(wake.status).pipe(
        Effect.map((snapshot) =>
          Option.getOrThrow(snapshot).statuses.map(({ state, members }) => ({ state, members })),
        ),
      );
      yield* wake.save({
        environmentId: desktop,
        alsoWakes: [wsl],
        method: { type: "command", argv: ["etherwake"] },
      });
      yield* wake.wake(desktop);
      expect(yield* statuses).toEqual([{ state: "waking", members: [desktop, wsl] }]);

      awake.add(desktop);
      yield* TestClock.adjust("3 seconds");
      expect(yield* statuses).toEqual([{ state: "waking", members: [wsl] }]);

      yield* TestClock.adjust("3 minutes");
      expect(yield* statuses).toEqual([{ state: "failed", members: [wsl] }]);

      yield* wake.remove(desktop);
      expect(yield* statuses).toEqual([]);
    }).pipe(
      Effect.provide(
        EnvironmentWake.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Model peers that wake one at a time without starting peer servers.
              Layer.mock(PeerLinks.PeerLinks)({
                disabled: undefined,
                names: Effect.succeed([]),
                get: (id) => Effect.succeedSome(link(id)),
                resolve: (id) =>
                  awake.has(id)
                    ? Effect.succeed({ capabilities: {} } as PeerLinks.ResolvedPeerLink)
                    : Effect.fail(new PeerLinkError({ reason: "unreachable", message: "asleep" })),
              }),
              // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The test supplies the waker identity.
              Layer.mock(ServerEnvironment.ServerEnvironment)({
                getEnvironmentId: Effect.succeed(waker),
              }),
              ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "wake-test-" }),
              FetchHttpClient.layer,
              Layer.succeed(EnvironmentWake.wakeMethodRunner, () => Effect.succeed({})),
            ),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );
  }),
);
