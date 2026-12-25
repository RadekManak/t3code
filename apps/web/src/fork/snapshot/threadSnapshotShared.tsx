import { RegistryContext } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  GuideSnapshotPublished,
  GuideSnapshotPullRequestKey,
} from "@t3tools/contracts/guideSnapshot";
import type { ThreadSnapshotPublished } from "@t3tools/contracts/threadSnapshot";
import { msg, plural, part, T, useGT, useMessages, Var } from "gt-react";
import { useContext, useEffect, useEffectEvent, useState, type ReactNode } from "react";
import {
  ArrowRightIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  Trash2Icon,
} from "lucide-react";

import { useCloudLinkState } from "~/cloud/cloudLinkState";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { readLocalApi } from "~/localApi";
import { usePreparedConnection } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../components/ui/button";
import { DialogFooter, DialogPanel } from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { toastManager } from "../../components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { guideSnapshotEnvironment } from "./guideSnapshots";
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

/** A published link of either kind: a thread's snapshot or a pull request's guide. */
export type SharedLink = ThreadSnapshotPublished | GuideSnapshotPublished;

export const isGuideLink = (link: SharedLink): link is GuideSnapshotPublished =>
  !("threadId" in link);

type LinkList<Link> = {
  readonly status: "loading" | "ready" | "failed";
  readonly snapshots: ReadonlyArray<Link>;
};

const NO_LINKS: LinkList<never> = { status: "ready", snapshots: [] };

/**
 * Links an environment serves, newest first, read on mount and on every publish or revoke, since
 * another client can publish or revoke one at any time. A null `key` reads nothing.
 */
function useLinkList<Link extends SharedLink>(
  key: string | null,
  read: (signal: AbortSignal) => Promise<AtomCommandResult<ReadonlyArray<Link>, unknown>>,
): LinkList<Link> {
  const registry = useContext(RegistryContext);
  const [state, setState] = useState<LinkList<Link>>({ status: "loading", snapshots: [] });
  const readLinks = useEffectEvent(read);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the list lives on the server, and no atom holds it
  useEffect(() => {
    if (key === null) return;
    let controller = new AbortController();
    const refresh = () => {
      controller.abort();
      controller = new AbortController();
      const { signal } = controller;
      void readLinks(signal).then((result) => {
        if (signal.aborted) return;
        setState((previous) =>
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
    };
    refresh();
    const unsubscribe = registry.subscribe(snapshotListRevisionAtom, refresh);
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [registry, key]);

  return key === null ? NO_LINKS : state;
}

/** The snapshots an environment serves, of one thread or of all. */
export function useSnapshotList(environmentId: EnvironmentId, threadId?: ThreadId) {
  const registry = useContext(RegistryContext);
  return useLinkList(`${environmentId}:${threadId ?? ""}`, (signal) =>
    runAtomCommand(
      registry,
      threadSnapshotEnvironment.list,
      { environmentId, input: threadId === undefined ? {} : { threadId } },
      { reportFailure: false, signal },
    ),
  );
}

/** The guide links an environment serves, of one pull request or of all; none when disabled. */
export function useGuideSnapshotList(
  environmentId: EnvironmentId,
  pullRequest: GuideSnapshotPullRequestKey | undefined,
  enabled: boolean,
) {
  const registry = useContext(RegistryContext);
  const key =
    pullRequest === undefined
      ? ""
      : `${pullRequest.host ?? ""}/${pullRequest.repository}#${pullRequest.number}`;
  return useLinkList(enabled ? `${environmentId}:${key}` : null, (signal) =>
    runAtomCommand(
      registry,
      guideSnapshotEnvironment.list,
      { environmentId, input: pullRequest === undefined ? {} : { pullRequest } },
      { reportFailure: false, signal },
    ),
  );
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

/** "Date · size · what it includes" for a thread link, "date · written for · size" for a guide. */
export function useDescribeSnapshot() {
  const gt = useGT();
  return (snapshot: SharedLink) => {
    if (isGuideLink(snapshot)) {
      return [
        new Date(snapshot.createdAt).toLocaleString(),
        gt`written for ${{ commit: snapshot.headSha.slice(0, 7) }}`,
        formatSnapshotBytes(snapshot.sizeBytes),
      ].join(" · ");
    }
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
  const revokeThread = useAtomCommand(threadSnapshotEnvironment.revoke, { reportFailure: false });
  const revokeGuide = useAtomCommand(guideSnapshotEnvironment.revoke, { reportFailure: false });
  const [revoking, setRevoking] = useState<ReadonlySet<string>>(new Set());
  const run = async (snapshots: ReadonlyArray<SharedLink>) => {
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
      const input = { environmentId, input: { code: snapshot.code } };
      const result = isGuideLink(snapshot) ? await revokeGuide(input) : await revokeThread(input);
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
  readonly snapshot: { readonly path: string };
  readonly linkFor: ReturnType<typeof useSnapshotLinks>;
  readonly onRevoke: () => void;
  readonly revoking: boolean;
}) {
  const gt = useGT();
  const link = linkFor(snapshot.path);
  const { copyToClipboard, isCopied } = useCopyLink();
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

const useCopyLink = () =>
  useCopyToClipboard({
    target: {
      target: "read-only link",
      unavailableMessage: msg("Clipboard API is unavailable while copying the read-only link."),
      failureMessage: msg("Failed to copy the read-only link to the clipboard."),
    },
  });

/**
 * The dialog's published step: the new link to copy, download or revoke, and the earlier links
 * to the same thread or guide.
 */
export function SnapshotLinkReceipt({
  environmentId,
  snapshot,
  earlier,
  earlierHeading,
  onManage,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly snapshot: SharedLink;
  readonly earlier: ReadonlyArray<SharedLink>;
  readonly earlierHeading: ReactNode;
  readonly onManage: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const linkFor = useSnapshotLinks(environmentId);
  const link = linkFor(snapshot.path);
  const others = earlier.filter((entry) => entry.code !== snapshot.code);
  const { revoking, revoke } = useRevokeSnapshots(environmentId);
  const describe = useDescribeSnapshot();
  const { copyToClipboard, isCopied } = useCopyLink();
  const revokeThis = async () => {
    if (await revoke([snapshot])) {
      toastManager.add({ type: "success", title: gt`Read-only link revoked` });
      onClose();
    }
  };
  return (
    <>
      <DialogPanel>
        {link === null ? (
          <p className="text-muted-foreground text-sm">
            <T>
              Its link could not be built. This server serves it at <Var>{snapshot.path}</Var>.
            </T>
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <Input
                readOnly
                aria-label={gt`Read-only link`}
                value={link.url}
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button size="sm" variant="outline" onClick={() => copyToClipboard(link.url)}>
                {isCopied ? <CheckIcon /> : <CopyIcon />}
                {isCopied ? gt`Copied` : gt`Copy link`}
              </Button>
            </div>
            {link.viaConnect ? null : (
              <p className="text-muted-foreground text-xs">
                <T>
                  This link uses this server&apos;s own address, so only people who can reach this
                  server can open it. Link the server to T3 Connect for a public address.
                </T>
              </p>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={link === null}
            onClick={() => link && void readLocalApi()?.shell.openExternal(link.downloadUrl)}
          >
            <DownloadIcon />
            <T>Download HTML</T>
          </Button>
          <Button
            size="sm"
            variant="ghost-destructive"
            disabled={revoking.has(snapshot.code)}
            onClick={() => void revokeThis()}
          >
            <T context="verb, ends the read-only link">Revoke</T>
          </Button>
        </div>
        {others.length > 0 ? (
          <section className="flex flex-col gap-2">
            <h3 className="font-medium text-sm">{earlierHeading}</h3>
            <ul className="divide-y rounded-lg border">
              {others.map((entry) => (
                <li key={entry.code} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="min-w-0 truncate text-muted-foreground text-xs">
                    {describe(entry)}
                  </span>
                  <SnapshotRowActions
                    snapshot={entry}
                    linkFor={linkFor}
                    revoking={revoking.has(entry.code)}
                    onRevoke={() => void revoke([entry])}
                  />
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        <Button variant="link" size="sm" className="sm:mr-auto" onClick={onManage}>
          <T>Manage in Settings</T>
          <ArrowRightIcon />
        </Button>
        <Button size="sm" onClick={onClose}>
          <T context="button that closes the dialog">Done</T>
        </Button>
      </DialogFooter>
    </>
  );
}
