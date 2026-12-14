import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
  type AuthEnvironmentScope,
} from "../auth.ts";
import { RpcScopeAuthorization } from "../rpc.ts";
import {
  ThreadSnapshotDraft,
  ThreadSnapshotError,
  ThreadSnapshotListInput,
  ThreadSnapshotPrepareInput,
  ThreadSnapshotPublishInput,
  ThreadSnapshotPublished,
  ThreadSnapshotRevoked,
  ThreadSnapshotRevokeInput,
} from "./threadSnapshot.ts";

/** Served only where the environment announces `capabilities.threadSnapshots`. */
export const THREAD_SNAPSHOT_RPC_METHODS = {
  prepare: "threadSnapshots.prepare",
  publish: "threadSnapshots.publish",
  list: "threadSnapshots.list",
  revoke: "threadSnapshots.revoke",
} as const;

const error = Schema.Union([ThreadSnapshotError, EnvironmentAuthorizationError]);

export const ThreadSnapshotRpcGroup = RpcGroup.make(
  Rpc.make(THREAD_SNAPSHOT_RPC_METHODS.prepare, {
    payload: ThreadSnapshotPrepareInput,
    success: ThreadSnapshotDraft,
    error,
  }),
  Rpc.make(THREAD_SNAPSHOT_RPC_METHODS.publish, {
    payload: ThreadSnapshotPublishInput,
    success: ThreadSnapshotPublished,
    error,
  }),
  Rpc.make(THREAD_SNAPSHOT_RPC_METHODS.list, {
    payload: ThreadSnapshotListInput,
    success: Schema.Array(ThreadSnapshotPublished),
    error,
  }),
  Rpc.make(THREAD_SNAPSHOT_RPC_METHODS.revoke, {
    payload: ThreadSnapshotRevokeInput,
    success: ThreadSnapshotRevoked,
    error,
  }),
).middleware(RpcScopeAuthorization);

const isThreadSnapshotMethod = (method: string) =>
  (Object.values(THREAD_SNAPSHOT_RPC_METHODS) as ReadonlyArray<string>).includes(method);

/**
 * A snapshot hands a thread to whoever holds its link, as a guest link does, so preparing or
 * publishing one needs `access:write` and the right to read the thread. Reading a file for the
 * snapshot is a filesystem read. Listing shows links, and revoking only removes one, so
 * neither needs more than `access:write`. Empty for any other method.
 */
export function threadSnapshotRequiredScopes(
  method: string,
  input: unknown,
): ReadonlyArray<AuthEnvironmentScope> {
  if (!isThreadSnapshotMethod(method)) return [];
  switch (method) {
    case THREAD_SNAPSHOT_RPC_METHODS.prepare: {
      const files = (input as ThreadSnapshotPrepareInput | undefined)?.includeFiles;
      return [
        AuthAccessWriteScope,
        AuthOrchestrationReadScope,
        ...(files === undefined || files.length === 0 ? [] : [AuthFilesystemReadScope]),
      ];
    }
    case THREAD_SNAPSHOT_RPC_METHODS.publish:
      return [AuthAccessWriteScope, AuthOrchestrationReadScope];
    default:
      return [AuthAccessWriteScope];
  }
}
