import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";

import type * as NetService from "@t3tools/shared/Net";

const RETRY_INTERVAL = "2 seconds";
const RETRIES = 150;

// Mirrored WSL networking blocks the port on Windows while Linux keeps closed connections of the
// last server. WSL itself can still use it, so only a port that something answers on is taken.
export const isPortFree =
  (net: Pick<NetService.NetServiceShape, "canListenOnHost" | "hasListenerOnHost">) =>
  (port: number): Effect.Effect<boolean> =>
    net
      .canListenOnHost(port, "127.0.0.1")
      .pipe(
        Effect.flatMap((canListen) =>
          canListen
            ? Effect.succeed(true)
            : net.hasListenerOnHost(port, "127.0.0.1").pipe(Effect.map((answers) => !answers)),
        ),
      );

// A restarted app can find the WSL port still held by the server it replaces.
export const make = Effect.fn("desktop.fork.wslPortRetry.make")(function* (
  isPortFree: (port: number) => Effect.Effect<boolean>,
) {
  const takenRef = yield* Ref.make(false);
  const handle = yield* FiberHandle.make<void>();

  return {
    clear: Ref.set(takenRef, false),
    // Returns at once, because callers hold the reconcile lock and the UI waits for them.
    portTaken: Effect.fn("desktop.fork.wslPortRetry.portTaken")(function* (
      port: number,
      reconcile: Effect.Effect<void>,
    ) {
      yield* Ref.set(takenRef, true);
      const retryOnce = isPortFree(port).pipe(
        Effect.flatMap((free) => (free ? reconcile : Effect.void)),
        Effect.andThen(Ref.get(takenRef)),
      );
      yield* FiberHandle.run(
        handle,
        Effect.sleep(RETRY_INTERVAL).pipe(
          Effect.andThen(
            retryOnce.pipe(
              Effect.repeat({
                while: (taken) => taken,
                times: RETRIES - 1,
                schedule: Schedule.spaced(RETRY_INTERVAL),
              }),
            ),
          ),
          Effect.asVoid,
        ),
        { onlyIfMissing: true },
      );
    }),
  };
});
