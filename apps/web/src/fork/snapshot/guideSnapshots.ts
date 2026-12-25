import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { GUIDE_SNAPSHOT_RPC_METHODS } from "@t3tools/contracts/guideSnapshotRpc";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type PullRequestRef } from "@t3tools/contracts/pullRequest";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "../../state/presentation";

export const guideSnapshotEnvironment = {
  prepare: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:guide-snapshots:prepare",
    tag: GUIDE_SNAPSHOT_RPC_METHODS.prepare,
  }),
  publish: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:guide-snapshots:publish",
    tag: GUIDE_SNAPSHOT_RPC_METHODS.publish,
  }),
  revoke: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:guide-snapshots:revoke",
    tag: GUIDE_SNAPSHOT_RPC_METHODS.revoke,
  }),
  // A command for the same reason as the thread list: listing needs `access:write`.
  list: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:guide-snapshots:list",
    tag: GUIDE_SNAPSHOT_RPC_METHODS.list,
  }),
};

/** Whether this environment offers "Share guide as HTML…": an upstream server does not. */
export const canShareGuideAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const serverConfig = get(environmentPresentations.serverConfigsAtom).get(environmentId);
    return (
      serverConfig?.environment.capabilities.guideSnapshots === true &&
      get(guideSnapshotEnvironment.prepare.permissionAtom(environmentId)) &&
      get(guideSnapshotEnvironment.publish.permissionAtom(environmentId)) &&
      get(guideSnapshotEnvironment.revoke.permissionAtom(environmentId))
    );
  }).pipe(Atom.withLabel(`guide-snapshots:available:${environmentId}`)),
);

interface GuideSnapshotRequest {
  readonly id: number;
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
}

/** The guide the share dialog is open for, hosted once at the root. */
export const guideSnapshotDialogAtom = Atom.make<GuideSnapshotRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("guide-snapshots:dialog"),
);

let nextRequestId = 0;

export const openGuideSnapshotDialog = (environmentId: EnvironmentId, reference: PullRequestRef) =>
  appAtomRegistry.set(guideSnapshotDialogAtom, {
    id: ++nextRequestId,
    environmentId,
    reference,
  });

export const closeGuideSnapshotDialog = (request: GuideSnapshotRequest) =>
  appAtomRegistry.update(guideSnapshotDialogAtom, (current) =>
    current?.id === request.id ? null : current,
  );
