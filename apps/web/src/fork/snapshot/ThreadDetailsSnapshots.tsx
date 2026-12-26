import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import { canShareSnapshotAtom } from "./threadSnapshots";
import {
  SHARED_SNAPSHOTS_SECTION_ID,
  sharedSnapshotsThreadFilterAtom,
} from "./threadSnapshotDialogState";
import { useSnapshotList } from "./threadSnapshotShared";

/** `Read-only links  2 ›`, opening Settings narrowed to this thread's links. */
export function ThreadDetailsSnapshots(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const canShare = useAtomValue(canShareSnapshotAtom(props.environmentId));
  return canShare ? <SnapshotsRow {...props} /> : null;
}

function SnapshotsRow({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { snapshots } = useSnapshotList(environmentId, threadId);
  const count = snapshots.length;
  if (count === 0) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-shared-heading"
      title={gt`Read-only links`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <button
        type="button"
        onClick={() => {
          appAtomRegistry.set(sharedSnapshotsThreadFilterAtom, { environmentId, threadId });
          void navigate({ to: "/settings/archived", hash: SHARED_SNAPSHOTS_SECTION_ID });
        }}
        className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-left text-xs hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <span className="text-muted-foreground">{gt`Read-only links`}</span>
        <span className="ms-auto shrink-0 tabular-nums">
          {gt`${plural({ count }, { one: part`${{ count }} active`, other: part`${{ count }} active` })}`}
        </span>
        <span className="shrink-0 text-muted-foreground">{gt`Manage`}</span>
        <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
      </button>
    </ThreadDetailsSection>
  );
}
