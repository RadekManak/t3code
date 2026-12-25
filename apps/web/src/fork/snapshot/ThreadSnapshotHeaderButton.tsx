import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { part, plural, T, useGT } from "gt-react";
import { LinkIcon } from "lucide-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { Button } from "../../components/ui/button";
import { canShareSnapshotAtom } from "./threadSnapshots";
import {
  SHARED_SNAPSHOTS_SECTION_ID,
  sharedSnapshotsThreadFilterAtom,
} from "./threadSnapshotDialogState";
import { useSnapshotList } from "./threadSnapshotShared";

/** Beside the guest-share status: shown only while the thread has a live HTML link. */
export function ThreadSnapshotHeaderButton({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const canShare = useAtomValue(canShareSnapshotAtom(threadRef.environmentId));
  return canShare ? <SnapshotIndicator threadRef={threadRef} /> : null;
}

function SnapshotIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { snapshots } = useSnapshotList(threadRef.environmentId, threadRef.threadId);
  const count = snapshots.length;
  if (count === 0) return null;
  return (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
      <LinkIcon aria-hidden className="size-3.5" />
      <span className="max-sm:hidden">
        {gt`${plural({ count }, { one: part`Shared as HTML`, other: part`${{ count }} HTML links` })}`}
      </span>
      <Button
        size="xs"
        variant="ghost-muted"
        onClick={() => {
          appAtomRegistry.set(sharedSnapshotsThreadFilterAtom, threadRef);
          void navigate({ to: "/settings/archived", hash: SHARED_SNAPSHOTS_SECTION_ID });
        }}
      >
        <T>Manage</T>
      </Button>
    </div>
  );
}
