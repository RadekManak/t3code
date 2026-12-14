import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ThreadSnapshotPublished } from "@t3tools/contracts/threadSnapshot";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentIdsKey } from "~/state/environmentAtomList";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { useSettingsScope } from "../../components/settings/SettingsScopeContext";
import { settingsScopeEnvironmentLabels } from "../../components/settings/settingsScopeAxis";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { canShareSnapshotListAtom } from "./threadSnapshots";
import {
  SHARED_SNAPSHOTS_SECTION_ID,
  sharedSnapshotsThreadFilterAtom,
} from "./threadSnapshotDialogState";
import {
  SnapshotRowActions,
  useDescribeSnapshot,
  useRevokeSnapshots,
  useSnapshotLinks,
  useSnapshotList,
} from "./threadSnapshotShared";

/**
 * Every read-only link on the environments in scope, whatever became of its thread: a snapshot
 * of an archived or deleted thread still serves its link. An environment with none shows
 * nothing.
 */
export function ThreadSnapshotsSettingsSection() {
  const { scope, environments } = useSettingsScope();
  const ids = scope.environmentIds;
  const available = useAtomValue(canShareSnapshotListAtom(environmentIdsKey(ids)));
  const filter = useAtomValue(sharedSnapshotsThreadFilterAtom);
  const capable = ids.filter((_, index) => available[index] === true);
  const targetEnvironment =
    filter !== null && capable.includes(filter.environmentId) ? filter.environmentId : capable[0];
  return capable.map((environmentId) => {
    const environment = environments.find((entry) => entry.environmentId === environmentId);
    const labels = environment ? settingsScopeEnvironmentLabels(environment, environments) : null;
    return (
      <EnvironmentSnapshots
        key={environmentId}
        environmentId={environmentId}
        sectionId={environmentId === targetEnvironment ? SHARED_SNAPSHOTS_SECTION_ID : undefined}
        threadFilter={filter?.environmentId === environmentId ? filter.threadId : null}
        label={
          capable.length > 1 && labels
            ? labels.secondary
              ? `${labels.primary} (${labels.secondary})`
              : labels.primary
            : null
        }
      />
    );
  });
}

interface ThreadSnapshots {
  readonly threadId: string;
  readonly title: string;
  readonly snapshots: ReadonlyArray<ThreadSnapshotPublished>;
}

/** Newest first, so a thread's first snapshot is its latest link. */
function groupByThread(snapshots: ReadonlyArray<ThreadSnapshotPublished>) {
  const groups = new Map<string, Array<ThreadSnapshotPublished>>();
  for (const snapshot of snapshots) {
    const group = groups.get(snapshot.threadId) ?? [];
    group.push(snapshot);
    groups.set(snapshot.threadId, group);
  }
  return [...groups].map(([threadId, group]): ThreadSnapshots => ({
    threadId,
    title: group[0]?.title ?? "",
    snapshots: group,
  }));
}

function EnvironmentSnapshots({
  environmentId,
  sectionId,
  threadFilter,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly sectionId: string | undefined;
  readonly threadFilter: string | null;
  readonly label: string | null;
}) {
  const gt = useGT();
  const list = useSnapshotList(environmentId);
  const linkFor = useSnapshotLinks(environmentId);
  const { revoking, revoke } = useRevokeSnapshots(environmentId);
  const groups = groupByThread(list.snapshots).filter(
    (group) => threadFilter === null || group.threadId === threadFilter,
  );
  // Mounting once the list is in lets a jump from the dialog land on the finished section.
  if (list.status === "loading" && list.snapshots.length === 0) return null;
  if (list.status !== "failed" && groups.length === 0 && threadFilter === null) return null;
  const title = gt`Shared read-only links`;
  return (
    <SettingsSection
      id={sectionId}
      title={label === null ? title : `${title} · ${label}`}
      description={gt`Each link opens a fixed copy of its thread until you revoke it.`}
      headerAction={
        threadFilter === null ? null : (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => appAtomRegistry.set(sharedSnapshotsThreadFilterAtom, null)}
          >
            <XIcon />
            <T>Show all threads</T>
          </Button>
        )
      }
    >
      {list.status === "failed" && groups.length === 0 ? (
        <SettingsRow title={gt`Could not load read-only links`} />
      ) : groups.length === 0 ? (
        <SettingsRow title={gt`This thread has no read-only links`} />
      ) : (
        groups.map((group) => (
          <ThreadGroup
            key={group.threadId}
            group={group}
            linkFor={linkFor}
            revoking={revoking}
            onRevoke={(snapshots) => void revoke(snapshots)}
          />
        ))
      )}
    </SettingsSection>
  );
}

function ThreadGroup({
  group,
  linkFor,
  revoking,
  onRevoke,
}: {
  readonly group: ThreadSnapshots;
  readonly linkFor: ReturnType<typeof useSnapshotLinks>;
  readonly revoking: ReadonlySet<string>;
  readonly onRevoke: (snapshots: ReadonlyArray<ThreadSnapshotPublished>) => void;
}) {
  const gt = useGT();
  const describe = useDescribeSnapshot();
  const [expanded, setExpanded] = useState(false);
  const [latest, ...older] = group.snapshots;
  if (latest === undefined) return null;
  const title = group.title === "" ? gt`Untitled thread` : group.title;
  const row = (snapshot: ThreadSnapshotPublished) => (
    <SnapshotRowActions
      snapshot={snapshot}
      linkFor={linkFor}
      revoking={revoking.has(snapshot.code)}
      onRevoke={() => onRevoke([snapshot])}
    />
  );
  return (
    <>
      <SettingsRow
        title={
          older.length === 0 ? (
            title
          ) : (
            <Button
              variant="ghost"
              size="xs"
              className="-ms-1.5 max-w-full"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? <ChevronDownIcon /> : <ChevronRightIcon />}
              <span className="truncate">{title}</span>
              <Badge variant="secondary" size="sm">
                {group.snapshots.length}
              </Badge>
            </Button>
          )
        }
        description={describe(latest)}
        control={row(latest)}
      />
      {expanded
        ? older.map((snapshot) => (
            <SettingsRow
              key={snapshot.code}
              className="ps-6"
              title={<span className="text-muted-foreground">{describe(snapshot)}</span>}
              control={row(snapshot)}
            />
          ))
        : null}
      {expanded && older.length > 0 ? (
        <div className="flex justify-end px-4 py-2">
          <Button
            size="xs"
            variant="ghost-destructive"
            disabled={older.some((snapshot) => revoking.has(snapshot.code))}
            onClick={() => onRevoke(older)}
          >
            <T>
              Revoke <Var>{older.length}</Var> older
            </T>
          </Button>
        </div>
      ) : null}
    </>
  );
}
