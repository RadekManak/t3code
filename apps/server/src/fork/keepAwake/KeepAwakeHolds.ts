import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

/** Upper bound on leases, so clients cannot grow the table without limit. */
const MAX_LEASES = 256;
/** Bounds a hold renewed only when work reports progress, such as a quiet setup script. */
export const WORK_HOLD = Duration.hours(2);

export interface KeepAwakeHoldsShape {
  /** Holds the machine awake until the surrounding scope closes. */
  readonly hold: (key: string) => Effect.Effect<void, never, Scope.Scope>;
  /** Holds the machine awake until `ttl` passes, unless renewed. */
  readonly lease: (key: string, ttl: Duration.Input) => Effect.Effect<void>;
  readonly release: (key: string) => Effect.Effect<void>;
  readonly wanted: Stream.Stream<boolean>;
}

function makeKeepAwakeHolds(): KeepAwakeHoldsShape {
  const holds = new Map<string, number>();
  const leases = new Map<string, number>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };

  const evaluate: Stream.Stream<boolean> = Stream.unwrap(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const [key, until] of leases) if (until <= now) leases.delete(key);
      const on = holds.size > 0 || leases.size > 0;
      if (leases.size === 0) return Stream.succeed(on);
      const wait = Math.max(0, Math.min(...leases.values()) - now);
      return Stream.concat(
        Stream.succeed(on),
        Stream.concat(
          Stream.fromEffectDrain(Effect.sleep(Duration.millis(wait))),
          Stream.suspend(() => evaluate),
        ),
      );
    }),
  );

  const changed = Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = () => void Queue.offerUnsafe(queue, undefined);
        listeners.add(listener);
        listener();
        return listener;
      }),
      (listener) => Effect.sync(() => listeners.delete(listener)),
    ),
  );

  return {
    hold: (key) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          holds.set(key, (holds.get(key) ?? 0) + 1);
          notify();
        }),
        () =>
          Effect.sync(() => {
            const count = (holds.get(key) ?? 1) - 1;
            if (count > 0) holds.set(key, count);
            else holds.delete(key);
            notify();
          }),
      ),
    lease: Effect.fn("KeepAwakeHolds.lease")(function* (key: string, ttl: Duration.Input) {
      const now = yield* Clock.currentTimeMillis;
      if (!leases.has(key) && leases.size >= MAX_LEASES) {
        for (const [held, until] of leases) if (until <= now) leases.delete(held);
        if (leases.size >= MAX_LEASES) return;
      }
      leases.set(key, now + Duration.toMillis(Duration.fromInputUnsafe(ttl)));
      notify();
    }),
    release: (key) =>
      Effect.sync(() => {
        if (leases.delete(key)) notify();
      }),
    wanted: changed.pipe(
      Stream.switchMap(() => evaluate),
      Stream.changes,
    ),
  };
}

export const KeepAwakeHolds = Context.Reference<KeepAwakeHoldsShape>(
  "t3/fork/keepAwake/KeepAwakeHolds",
  { defaultValue: makeKeepAwakeHolds },
);

/** Holds the machine awake while `effect` runs, for at most `limit` so a hung task lets it sleep. */
export const holdingAwake =
  (key: string, limit: Duration.Input = WORK_HOLD) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const holds = yield* KeepAwakeHolds;
      const held = yield* Scope.make();
      const release = Scope.close(held, Exit.void);
      yield* holds.hold(key).pipe(Scope.provide(held));
      yield* release.pipe(Effect.delay(limit), Effect.forkScoped);
      return yield* effect.pipe(Effect.ensuring(release));
    }).pipe(Effect.scoped);

/** For pollers: renews a short hold while `on`, and drops it once `on` turns false. */
export const renewWhile = Effect.fn("KeepAwakeHolds.renewWhile")(function* (
  key: string,
  on: boolean,
  ttl: Duration.Input = Duration.seconds(30),
) {
  const holds = yield* KeepAwakeHolds;
  yield* on ? holds.lease(key, ttl) : holds.release(key);
});

/** Checks `wanted` every few seconds for as long as the scope lives, renewing a short hold. */
export const pollHold = Effect.fn("KeepAwakeHolds.pollHold")(function* (
  key: string,
  wanted: Effect.Effect<boolean>,
) {
  yield* Effect.gen(function* () {
    yield* renewWhile(key, yield* wanted, Duration.seconds(45));
    yield* Effect.sleep(Duration.seconds(15));
  }).pipe(Effect.forever, Effect.forkScoped);
});

/**
 * Fork holds, including the lease each client renews only while someone is using it on this
 * machine; read by KeepAwake.
 */
export const forkKeepAwakeWanted = Effect.gen(function* () {
  return (yield* KeepAwakeHolds).wanted;
});
