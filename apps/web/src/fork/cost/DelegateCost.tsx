import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import { cn } from "../../lib/utils";
import { CostAmount } from "./CostParts";
import { useThreadCostRevision, useThreadCostSummary } from "./threadCostState";

/** A delegated thread's total cost, including its own delegates, on rows that open it. */
export function DelegateCost({
  environmentId,
  threadId,
  className,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  className?: string;
}) {
  const ref = { environmentId, threadId };
  const revision = useThreadCostRevision(ref);
  const summary = useThreadCostSummary(ref, revision ?? "", revision !== null);
  if (summary == null) return null;
  const usd = summary.ownUsd + summary.delegatesUsd;
  if (usd === 0 && !summary.unpriced) return null;
  return (
    <CostAmount
      usd={usd}
      total={summary.delegatesUsd > 0}
      flags={{
        unpriced: summary.unpriced,
        partial: summary.partial,
        approximate: summary.approximate,
      }}
      className={cn("shrink-0 text-2xs tabular-nums text-muted-foreground", className)}
    />
  );
}
