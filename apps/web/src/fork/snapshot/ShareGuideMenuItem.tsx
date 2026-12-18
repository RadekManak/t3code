import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { T } from "gt-react";
import { LinkIcon } from "lucide-react";

import { MenuItem } from "../../components/ui/menu";
import { canShareGuideAtom, openGuideSnapshotDialog } from "./guideSnapshots";

/** "Share guide as HTML…" in a pull request's actions menu; absent where the server lacks it. */
export function ShareGuideMenuItem({
  environmentId,
  reference,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
}) {
  const canShare = useAtomValue(canShareGuideAtom(environmentId));
  if (!canShare) return null;
  return (
    <MenuItem onClick={() => openGuideSnapshotDialog(environmentId, reference)}>
      <LinkIcon className="size-3.5" />
      <T>Share guide as HTML…</T>
    </MenuItem>
  );
}
