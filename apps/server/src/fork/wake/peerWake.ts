import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { type PeerLinkError, ThreadHandoffError } from "@t3tools/contracts/peerLink";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type * as PeerLinks from "../../peer/PeerLinks.ts";
import type * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as EnvironmentWake from "./EnvironmentWake.ts";

const WAKE_ON_MUTATION = new Set(["t3_thread_send", "t3_thread_launch", "t3_thread_import"]);

const resolveWithWake = (
  resolve: Effect.Effect<PeerLinks.ResolvedPeerLink, PeerLinkError>,
  wake: Option.Option<EnvironmentWake.EnvironmentWake["Service"]>,
  id: EnvironmentId,
) =>
  resolve.pipe(
    Effect.catchIf(
      (error) => error.reason === "unreachable" && Option.isSome(wake),
      (error) =>
        Option.match(wake, {
          onNone: () => Effect.fail(error),
          onSome: (service) => service.wakeAndWait(id).pipe(Effect.mapError(() => error)),
        }),
    ),
  );

export const resolvePeerCall = (
  links: PeerLinks.PeerLinks["Service"],
  wake: Option.Option<EnvironmentWake.EnvironmentWake["Service"]>,
  input: {
    readonly tool: string;
    readonly environmentId: EnvironmentId;
    readonly limits: PeerMcpClient.PeerCallLimits;
  },
) => {
  const resolved = links.resolve(input.environmentId);
  return WAKE_ON_MUTATION.has(input.tool) &&
    input.limits.runtimeMode === "full-access" &&
    input.limits.interactionMode === "default"
    ? resolveWithWake(resolved, wake, input.environmentId)
    : resolved;
};

export const wakeBeforeDelegateLookup = (
  links: PeerLinks.PeerLinks["Service"],
  wake: Option.Option<EnvironmentWake.EnvironmentWake["Service"]>,
  id: EnvironmentId,
) =>
  Option.match(wake, {
    onNone: () => Effect.void,
    onSome: (service) =>
      service.canWake(id).pipe(
        Effect.flatMap((canWake) =>
          canWake ? resolveWithWake(links.resolve(id), wake, id).pipe(Effect.asVoid) : Effect.void,
        ),
        Effect.ignore,
      ),
  });

export const captureHandoffWake = Effect.fn("ThreadHandoff.captureWake")(function* (
  links: PeerLinks.PeerLinks["Service"],
) {
  const wake = yield* Effect.serviceOption(EnvironmentWake.EnvironmentWake);
  type Thread = Pick<OrchestrationV2AppThread, "runtimeMode" | "interactionMode" | "linkOrigin">;
  const canWake = (thread: Thread, id: EnvironmentId) =>
    Option.isSome(wake) &&
    thread.linkOrigin === undefined &&
    thread.runtimeMode === "full-access" &&
    thread.interactionMode === "default"
      ? wake.value.canWake(id).pipe(Effect.orElseSucceed(() => false))
      : Effect.succeed(false);
  const beforeMove = Effect.fn("ThreadHandoff.wakeBeforeMove")(function* (
    thread: Thread,
    id: EnvironmentId,
  ) {
    if (!(yield* canWake(thread, id))) return;
    yield* resolveWithWake(links.resolve(id), wake, id).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "failed",
            message: "The linked environment did not become available for the move.",
            cause,
          }),
      ),
    );
  });
  return { canWake, beforeMove };
});
