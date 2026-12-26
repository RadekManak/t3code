import {
  THREAD_SNAPSHOT_RPC_METHODS,
  ThreadSnapshotRpcGroup,
} from "@t3tools/contracts/threadSnapshotRpc";
import { ThreadSnapshotError } from "@t3tools/contracts/threadSnapshot";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { RpcInstrumentation } from "../../observability/RpcInstrumentation.ts";
import { ThreadSnapshots } from "./ThreadSnapshots.ts";

/** The snapshot calls as the WebSocket server carries them, beside the upstream group. */
export const ForkWsRpcGroup = ThreadSnapshotRpcGroup.middleware(RpcInstrumentation);

const unavailable = Effect.fail(new ThreadSnapshotError({ reason: "viewer_unavailable" }));

/**
 * Read from the server's services when a socket opens, and not asked of the layer, so a harness
 * that mounts only the upstream socket needs no snapshot service. Without one, each call fails.
 */
export const layerHandlers = Layer.effectContext(
  Effect.gen(function* () {
    const found = yield* Effect.serviceOption(ThreadSnapshots);
    const using = <A, E>(call: (snapshots: ThreadSnapshots["Service"]) => Effect.Effect<A, E>) =>
      Option.isSome(found) ? call(found.value) : unavailable;
    return yield* ForkWsRpcGroup.toHandlers({
      [THREAD_SNAPSHOT_RPC_METHODS.prepare]: (input) =>
        using((snapshots) => snapshots.prepare(input)),
      [THREAD_SNAPSHOT_RPC_METHODS.publish]: (input) =>
        using((snapshots) => snapshots.publish(input)),
      [THREAD_SNAPSHOT_RPC_METHODS.list]: (input) => using((snapshots) => snapshots.list(input)),
      [THREAD_SNAPSHOT_RPC_METHODS.revoke]: ({ code }) =>
        using((snapshots) => snapshots.revoke(code)),
    });
  }),
);
