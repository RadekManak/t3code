import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { createThreadDialog } from "../../components/chat/threadOverlayRetention";

export const threadSnapshotDialog = createThreadDialog("thread-snapshots:dialog-thread");
export const openThreadSnapshotDialog = threadSnapshotDialog.open;

/** The thread Settings → Shared snapshots narrows to when opened from one thread. */
export const sharedSnapshotsThreadFilterAtom = Atom.make<ScopedThreadRef | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("thread-snapshots:settings-thread-filter"),
);

export const SHARED_SNAPSHOTS_SECTION_ID = "shared-snapshots";
