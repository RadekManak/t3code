import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { CostAmount } from "./CostParts";
import { useThreadCostRevision, useThreadCostSummary } from "./threadCostState";

/**
 * A delegated thread's total cost, including its own delegates, on rows that open it. Rows that
 * give up a column for it pass what the column held as `fallback`, shown while there is no cost.
 */
export function DelegateCost({
  environmentId,
  threadId,
  className,
  fallback = null,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  className?: string;
  fallback?: ReactNode;
}) {
  const ref = { environmentId, threadId };
  const revision = useThreadCostRevision(ref);
  // A delegate that settled long ago may have no shell on this client, but still has a cost.
  const summary = useThreadCostSummary(ref, revision ?? "");
  if (summary == null) return fallback;
  const usd = summary.ownUsd + summary.delegatesUsd;
  if (usd === 0 && !summary.unpriced) return fallback;
  return (
    <CostAmount
      usd={usd}
      flags={{ unpriced: summary.unpriced, partial: summary.partial }}
      className={cn("shrink-0 text-2xs tabular-nums text-muted-foreground", className)}
    />
  );
}
