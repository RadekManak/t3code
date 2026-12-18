import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
import { canShareGuideAtom } from "./guideSnapshots";
import { canShareSnapshotListAtom } from "./threadSnapshots";
import {
  SHARED_SNAPSHOTS_SECTION_ID,
  sharedSnapshotsThreadFilterAtom,
} from "./threadSnapshotDialogState";
import {
  isGuideLink,
  SnapshotRowActions,
  useDescribeSnapshot,
  useGuideSnapshotList,
  useRevokeSnapshots,
  useSnapshotLinks,
  useSnapshotList,
  type SharedLink,
} from "./threadSnapshotShared";

/**
 * Every read-only link on the environments in scope, of threads and of review guides, whatever
 * became of what it copies: a snapshot of a deleted thread still serves its link. An environment
 * with none shows nothing.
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

interface LinkGroup {
  readonly key: string;
  readonly title: string;
  readonly guide: boolean;
  readonly snapshots: ReadonlyArray<SharedLink>;
}

/** By thread or pull request, newest first, so a group's first link is its latest. */
function groupLinks(links: ReadonlyArray<SharedLink>): ReadonlyArray<LinkGroup> {
  const groups = new Map<string, Array<SharedLink>>();
  for (const link of links.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    const key = isGuideLink(link)
      ? `guide:${link.pullRequest.host ?? ""}/${link.pullRequest.repository}#${link.pullRequest.number}`
      : `thread:${link.threadId}`;
    groups.set(key, [...(groups.get(key) ?? []), link]);
  }
  return [...groups].map(([key, group]): LinkGroup => {
    const latest = group[0];
    const reference =
      latest !== undefined && isGuideLink(latest)
        ? `${latest.pullRequest.repository}#${latest.pullRequest.number}`
        : null;
    return {
      key,
      title:
        reference === null
          ? (latest?.title ?? "")
          : latest?.title
            ? `${latest.title} · ${reference}`
            : reference,
      guide: reference !== null,
      snapshots: group,
    };
  });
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
  const guides = useGuideSnapshotList(
    environmentId,
    undefined,
    useAtomValue(canShareGuideAtom(environmentId)),
  );
  const linkFor = useSnapshotLinks(environmentId);
  const { revoking, revoke } = useRevokeSnapshots(environmentId);
  const groups = groupLinks(
    threadFilter === null ? [...list.snapshots, ...guides.snapshots] : list.snapshots,
  ).filter((group) => threadFilter === null || group.key === `thread:${threadFilter}`);
  // Mounting once the lists are in lets a jump from a dialog land on the finished section.
  if (
    (list.status === "loading" && list.snapshots.length === 0) ||
    (guides.status === "loading" && guides.snapshots.length === 0)
  ) {
    return null;
  }
  const failed = list.status === "failed" || guides.status === "failed";
  if (!failed && groups.length === 0 && threadFilter === null) return null;
  const title = gt`Shared read-only links`;
  return (
    <SettingsSection
      id={sectionId}
      title={label === null ? title : `${title} · ${label}`}
      description={gt`Each link opens a fixed copy of its thread or review guide until you revoke it.`}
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
      {failed && groups.length === 0 ? (
        <SettingsRow title={gt`Could not load read-only links`} />
      ) : groups.length === 0 ? (
        <SettingsRow title={gt`This thread has no read-only links`} />
      ) : (
        groups.map((group) => (
          <ThreadGroup
            key={group.key}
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
  readonly group: LinkGroup;
  readonly linkFor: ReturnType<typeof useSnapshotLinks>;
  readonly revoking: ReadonlySet<string>;
  readonly onRevoke: (snapshots: ReadonlyArray<SharedLink>) => void;
}) {
  const gt = useGT();
  const describe = useDescribeSnapshot();
  const [expanded, setExpanded] = useState(false);
  const [latest, ...older] = group.snapshots;
  if (latest === undefined) return null;
  const named = group.title === "" ? gt`Untitled thread` : group.title;
  const title = group.guide ? (
    <span className="flex min-w-0 items-center gap-1.5">
      <Badge variant="outline" size="sm">
        <T>Guide</T>
      </Badge>
      <span className="truncate">{named}</span>
    </span>
  ) : (
    named
  );
  const row = (snapshot: SharedLink) => (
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
