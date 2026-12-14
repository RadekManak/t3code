import { RegistryContext } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadSnapshotPublished } from "@t3tools/contracts/threadSnapshot";
import { msg, plural, part, useGT, useMessages } from "gt-react";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useContext, useEffect, useState } from "react";
import { CheckIcon, CopyIcon, DownloadIcon, ExternalLinkIcon, Trash2Icon } from "lucide-react";

import { useCloudLinkState } from "~/cloud/cloudLinkState";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { readLocalApi } from "~/localApi";
import { usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import { toastManager } from "../../components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { snapshotListRevisionAtom, threadSnapshotEnvironment } from "./threadSnapshots";
import { formatSnapshotBytes, snapshotPublicLink } from "./threadSnapshotDialog.logic";

/** Builds a snapshot's public link in this environment: its T3 Connect host, else its own address. */
export function useSnapshotLinks(environmentId: EnvironmentId) {
  const cloudLink = useCloudLinkState(environmentId);
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  return (path: string) =>
    snapshotPublicLink({ path, tunnelHostname: cloudLink.data?.tunnelHostname, httpBaseUrl });
}

type SnapshotList = {
  readonly status: "loading" | "ready" | "failed";
  readonly snapshots: ReadonlyArray<ThreadSnapshotPublished>;
};

const readSnapshotList = (
  registry: AtomRegistry.AtomRegistry,
  target: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId | undefined },
  update: (next: (previous: SnapshotList) => SnapshotList) => void,
  signal?: AbortSignal,
) =>
  runAtomCommand(
    registry,
    threadSnapshotEnvironment.list,
    {
      environmentId: target.environmentId,
      input: target.threadId === undefined ? {} : { threadId: target.threadId },
    },
    { reportFailure: false, ...(signal === undefined ? {} : { signal }) },
  ).then((result) => {
    if (signal?.aborted) return;
    update((previous) =>
      result._tag === "Success"
        ? {
            status: "ready",
            snapshots: result.value.toSorted((left, right) =>
              right.createdAt.localeCompare(left.createdAt),
            ),
          }
        : { status: "failed", snapshots: previous.snapshots },
    );
  });

/**
 * The snapshots an environment serves, of one thread or of all, newest first. Read on mount and
 * on `refresh`, since another client can publish or revoke one at any time.
 */
export function useSnapshotList(environmentId: EnvironmentId, threadId?: ThreadId) {
  const registry = useContext(RegistryContext);
  const [state, setState] = useState<SnapshotList>({ status: "loading", snapshots: [] });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list lives on the server, and no atom holds it
  useEffect(() => {
    let controller = new AbortController();
    const read = () => {
      controller.abort();
      controller = new AbortController();
      void readSnapshotList(registry, { environmentId, threadId }, setState, controller.signal);
    };
    read();
    const unsubscribe = registry.subscribe(snapshotListRevisionAtom, read);
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [registry, environmentId, threadId]);

  return state;
}

/** The message of a failed command and, for a snapshot error, the reason the server gave. */
export function snapshotFailure(result: AtomCommandResult<unknown, unknown>): {
  readonly message: string | null;
  readonly reason: string | null;
} | null {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return null;
  const error = squashAtomCommandFailure(result);
  const reason =
    typeof error === "object" && error !== null && "reason" in error ? String(error.reason) : null;
  return { message: error instanceof Error ? error.message : null, reason };
}

/** "Date · size · what it includes", for a snapshot row. */
export function useDescribeSnapshot() {
  const gt = useGT();
  return (snapshot: ThreadSnapshotPublished) => {
    const { options } = snapshot;
    const files = options.includeFiles.length;
    const skipped = options.excludeRunIds.length;
    const included = [
      options.includeToolOutput ? gt`tool output` : null,
      options.includeReasoning ? gt`reasoning` : null,
      options.includePlans ? gt`plans` : null,
      files > 0
        ? gt`${plural({ count: files }, { one: part`${{ count: files }} file`, other: part`${{ count: files }} files` })}`
        : null,
    ].filter((entry) => entry !== null);
    return [
      new Date(snapshot.createdAt).toLocaleString(),
      formatSnapshotBytes(snapshot.sizeBytes),
      included.length === 0
        ? gt`Conversation only`
        : gt`Includes ${{ parts: included.join(", ") }}`,
      skipped > 0
        ? gt`${plural({ count: skipped }, { one: part`${{ count: skipped }} turn left out`, other: part`${{ count: skipped }} turns left out` })}`
        : null,
    ]
      .filter((entry) => entry !== null)
      .join(" · ");
  };
}

/** Every open list reads the server again. */
export const refreshSnapshotLists = () =>
  appAtomRegistry.update(snapshotListRevisionAtom, (revision) => revision + 1);

/**
 * Revoking deletes the file, so every link to it stops opening: each revoke asks first, and
 * one question covers a batch.
 */
export function useRevokeSnapshots(environmentId: EnvironmentId) {
  const m = useMessages();
  const revoke = useAtomCommand(threadSnapshotEnvironment.revoke, { reportFailure: false });
  const [revoking, setRevoking] = useState<ReadonlySet<string>>(new Set());
  const run = async (snapshots: ReadonlyArray<ThreadSnapshotPublished>) => {
    const count = snapshots.length;
    if (count === 0) return false;
    const question =
      count === 1
        ? m(
            msg`Revoke this read-only link? It stops working for everyone and the file is deleted from this server.`,
          )
        : m(
            msg`Revoke ${plural({ count }, { one: part`${{ count }} read-only link`, other: part`${{ count }} read-only links` })}? They stop working for everyone and the files are deleted from this server.`,
          );
    const confirmed =
      (await readLocalApi()
        ?.dialogs.confirm(question, { variant: "destructive" })
        .catch(() => false)) ?? false;
    if (!confirmed) return false;
    const codes = snapshots.map((snapshot) => snapshot.code);
    setRevoking((current) => new Set([...current, ...codes]));
    let failed: string | null = null;
    for (const snapshot of snapshots) {
      const result = await revoke({ environmentId, input: { code: snapshot.code } });
      const failure = snapshotFailure(result);
      if (failure !== null && failure.reason !== "snapshot_unavailable") {
        failed = failure.message ?? m(msg`The request failed.`);
      }
    }
    setRevoking((current) => new Set([...current].filter((code) => !codes.includes(code))));
    if (failed !== null) {
      toastManager.add({
        type: "error",
        title: m(msg`Could not revoke the link`),
        description: failed,
      });
    }
    refreshSnapshotLists();
    return failed === null;
  };
  return { revoking, revoke: run };
}

export function SnapshotRowActions({
  snapshot,
  linkFor,
  onRevoke,
  revoking,
}: {
  readonly snapshot: ThreadSnapshotPublished;
  readonly linkFor: ReturnType<typeof useSnapshotLinks>;
  readonly onRevoke: () => void;
  readonly revoking: boolean;
}) {
  const gt = useGT();
  const link = linkFor(snapshot.path);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "read-only link",
      unavailableMessage: msg("Clipboard API is unavailable while copying the read-only link."),
      failureMessage: msg("Failed to copy the read-only link to the clipboard."),
    },
  });
  return (
    <div className="flex shrink-0 items-center gap-1">
      <Button
        size="xs"
        variant="outline"
        disabled={link === null}
        onClick={() => link && copyToClipboard(link.url)}
      >
        {isCopied ? <CheckIcon /> : <CopyIcon />}
        {isCopied ? gt`Copied` : gt`Copy link`}
      </Button>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Open read-only link`}
        disabled={link === null}
        onClick={() => link && void readLocalApi()?.shell.openExternal(link.url)}
      >
        <ExternalLinkIcon />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt`Download HTML`}
        disabled={link === null}
        onClick={() => link && void readLocalApi()?.shell.openExternal(link.downloadUrl)}
      >
        <DownloadIcon />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost-destructive"
        aria-label={gt`Revoke read-only link`}
        disabled={revoking}
        onClick={onRevoke}
      >
        <Trash2Icon />
      </Button>
    </div>
  );
}
