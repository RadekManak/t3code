import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  type AuthEnvironmentScope,
} from "../auth.ts";
import { RpcScopeAuthorization } from "../rpc.ts";
import {
  GuideSnapshotDraft,
  GuideSnapshotError,
  GuideSnapshotListInput,
  GuideSnapshotPrepareInput,
  GuideSnapshotPublished,
  GuideSnapshotPublishInput,
  GuideSnapshotRevoked,
  GuideSnapshotRevokeInput,
} from "./guideSnapshot.ts";

/** Served only where the environment announces `capabilities.guideSnapshots`. */
export const GUIDE_SNAPSHOT_RPC_METHODS = {
  prepare: "guideSnapshots.prepare",
  publish: "guideSnapshots.publish",
  list: "guideSnapshots.list",
  revoke: "guideSnapshots.revoke",
} as const;

const error = Schema.Union([GuideSnapshotError, EnvironmentAuthorizationError]);

export const GuideSnapshotRpcGroup = RpcGroup.make(
  Rpc.make(GUIDE_SNAPSHOT_RPC_METHODS.prepare, {
    payload: GuideSnapshotPrepareInput,
    success: GuideSnapshotDraft,
    error,
  }),
  Rpc.make(GUIDE_SNAPSHOT_RPC_METHODS.publish, {
    payload: GuideSnapshotPublishInput,
    success: GuideSnapshotPublished,
    error,
  }),
  Rpc.make(GUIDE_SNAPSHOT_RPC_METHODS.list, {
    payload: GuideSnapshotListInput,
    success: Schema.Array(GuideSnapshotPublished),
    error,
  }),
  Rpc.make(GUIDE_SNAPSHOT_RPC_METHODS.revoke, {
    payload: GuideSnapshotRevokeInput,
    success: GuideSnapshotRevoked,
    error,
  }),
).middleware(RpcScopeAuthorization);

/**
 * As for a thread snapshot: preparing or publishing hands the guide, which reading a pull
 * request's guide already needs `orchestration:read` for, to whoever holds the link, so it also
 * needs `access:write`. Listing and revoking need only `access:write`. Empty for any other method.
 */
export function guideSnapshotRequiredScopes(method: string): ReadonlyArray<AuthEnvironmentScope> {
  switch (method) {
    case GUIDE_SNAPSHOT_RPC_METHODS.prepare:
    case GUIDE_SNAPSHOT_RPC_METHODS.publish:
      return [AuthAccessWriteScope, AuthOrchestrationReadScope];
    case GUIDE_SNAPSHOT_RPC_METHODS.list:
    case GUIDE_SNAPSHOT_RPC_METHODS.revoke:
      return [AuthAccessWriteScope];
    default:
      return [];
  }
}
