import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { THREAD_SNAPSHOT_RPC_METHODS } from "@t3tools/contracts/threadSnapshotRpc";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentAtomList } from "../../state/environmentAtomList";
import { environmentPresentations } from "../../state/presentation";

export const threadSnapshotEnvironment = {
  prepare: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:thread-snapshots:prepare",
    tag: THREAD_SNAPSHOT_RPC_METHODS.prepare,
  }),
  publish: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:thread-snapshots:publish",
    tag: THREAD_SNAPSHOT_RPC_METHODS.publish,
  }),
  revoke: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:thread-snapshots:revoke",
    tag: THREAD_SNAPSHOT_RPC_METHODS.revoke,
  }),
  // A command, not a query: listing needs `access:write`, and only commands check a session's
  // scopes before sending.
  list: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:thread-snapshots:list",
    tag: THREAD_SNAPSHOT_RPC_METHODS.list,
  }),
};

/** Bumped after a publish or revoke, so every open list of snapshots reads the server again. */
export const snapshotListRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-snapshots:list-revision"),
);

/**
 * Whether this environment offers "Share as HTML…": its server announces the feature (an
 * upstream server does not), and this session may prepare, publish and revoke there.
 */
export const canShareSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const serverConfig = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    return (
      serverConfig?.environment.capabilities.threadSnapshots === true &&
      get(threadSnapshotEnvironment.prepare.permissionAtom(environmentId)) &&
      get(threadSnapshotEnvironment.publish.permissionAtom(environmentId)) &&
      get(threadSnapshotEnvironment.revoke.permissionAtom(environmentId))
    );
  }).pipe(Atom.withLabel(`thread-snapshots:available:${environmentId}`)),
);

/** `canShareSnapshotAtom` for each environment of an `environmentIdsKey`, in order. */
export const canShareSnapshotListAtom = environmentAtomList(
  "thread-snapshots:available-list",
  canShareSnapshotAtom,
);
