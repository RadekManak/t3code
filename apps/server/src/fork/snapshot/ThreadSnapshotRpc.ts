import {
  GUIDE_SNAPSHOT_RPC_METHODS,
  GuideSnapshotRpcGroup,
} from "@t3tools/contracts/guideSnapshotRpc";
import { GuideSnapshotError } from "@t3tools/contracts/guideSnapshot";
import {
  THREAD_SNAPSHOT_RPC_METHODS,
  ThreadSnapshotRpcGroup,
} from "@t3tools/contracts/threadSnapshotRpc";
import { ThreadSnapshotError } from "@t3tools/contracts/threadSnapshot";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { RpcInstrumentation } from "../../observability/RpcInstrumentation.ts";
import { GuideSnapshots } from "./GuideSnapshots.ts";
import { ThreadSnapshots } from "./ThreadSnapshots.ts";

/** The snapshot calls as the WebSocket server carries them, beside the upstream group. */
export const ForkWsRpcGroup =
  ThreadSnapshotRpcGroup.merge(GuideSnapshotRpcGroup).middleware(RpcInstrumentation);

const unavailable = Effect.fail(new ThreadSnapshotError({ reason: "viewer_unavailable" }));
const guidesUnavailable = Effect.fail(new GuideSnapshotError({ reason: "viewer_unavailable" }));

/**
 * Read from the server's services when a socket opens, and not asked of the layer, so a harness
 * that mounts only the upstream socket needs no snapshot service. Without one, each call fails.
 */
export const layerHandlers = Layer.effectContext(
  Effect.gen(function* () {
    const found = yield* Effect.serviceOption(ThreadSnapshots);
    const using = <A, E>(call: (snapshots: ThreadSnapshots["Service"]) => Effect.Effect<A, E>) =>
      Option.isSome(found) ? call(found.value) : unavailable;
    const guides = yield* Effect.serviceOption(GuideSnapshots);
    const usingGuides = <A, E>(call: (guides: GuideSnapshots["Service"]) => Effect.Effect<A, E>) =>
      Option.isSome(guides) ? call(guides.value) : guidesUnavailable;
    return yield* ForkWsRpcGroup.toHandlers({
      [THREAD_SNAPSHOT_RPC_METHODS.prepare]: (input) =>
        using((snapshots) => snapshots.prepare(input)),
      [THREAD_SNAPSHOT_RPC_METHODS.publish]: (input) =>
        using((snapshots) => snapshots.publish(input)),
      [THREAD_SNAPSHOT_RPC_METHODS.list]: (input) => using((snapshots) => snapshots.list(input)),
      [THREAD_SNAPSHOT_RPC_METHODS.revoke]: ({ code }) =>
        using((snapshots) => snapshots.revoke(code)),
      [GUIDE_SNAPSHOT_RPC_METHODS.prepare]: (input) =>
        usingGuides((guides) => guides.prepare(input)),
      [GUIDE_SNAPSHOT_RPC_METHODS.publish]: (input) =>
        usingGuides((guides) => guides.publish(input)),
      [GUIDE_SNAPSHOT_RPC_METHODS.list]: (input) => usingGuides((guides) => guides.list(input)),
      [GUIDE_SNAPSHOT_RPC_METHODS.revoke]: ({ code }) =>
        usingGuides((guides) => guides.revoke(code)),
    });
  }),
);
