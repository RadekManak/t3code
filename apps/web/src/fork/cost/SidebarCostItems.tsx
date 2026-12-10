import { useAtomValue } from "@effect/atom-react";
import { threadCostRevision } from "@t3tools/client-runtime/fork/threadCost";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { SidebarRowToken } from "@t3tools/client-runtime/thread-row-layout";
import { part, plural, useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { CostAmount, MAKER_BACKGROUND, MakerDot } from "./CostParts";
import { modelDisplayName } from "./modelNames";
import { useThreadCostSummary } from "./threadCostState";

/** The sidebar's Cost and Models items; rows that mount together share one request. */
export function SidebarCostItem({
  thread,
  token,
}: {
  thread: EnvironmentThreadShell;
  token: SidebarRowToken;
}) {
  const gt = useGT();
  const summary = useThreadCostSummary(
    { environmentId: thread.environmentId, threadId: thread.id },
    threadCostRevision(thread),
    thread.latestRun !== null,
  );
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(thread.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  if (summary == null) return null;
  const flags = {
    unpriced: summary.unpriced,
    partial: summary.partial,
    approximate: summary.approximate,
  };

  if (token.id === "cost") {
    if (summary.ownUsd + summary.delegatesUsd === 0 && !summary.unpriced) return null;
    return token.form === "wide" ? (
      <CostAmount
        usd={summary.ownUsd}
        delegatesUsd={summary.delegatesUsd}
        flags={flags}
        className="shrink-0 text-secondary-label text-xs"
      />
    ) : (
      <CostAmount
        usd={summary.ownUsd + summary.delegatesUsd}
        flags={flags}
        className="shrink-0 text-secondary-label text-xs"
      />
    );
  }

  if (summary.mainModel === undefined) return null;
  const mainName = modelDisplayName(providers, summary.mainModel, thread.providerInstanceId);
  if (token.form === "wide") {
    const others = summary.modelCount - 1;
    return (
      <span className="flex min-w-0 items-center gap-1 text-secondary-label text-xs">
        <MakerDot model={summary.mainModel} />
        <span className="min-w-0 truncate">{mainName}</span>
        {others > 0 ? <span className="shrink-0">+{others}</span> : null}
      </span>
    );
  }
  const total = summary.makerMix.reduce((sum, entry) => sum + entry.usd, 0);
  const segments = total > 0 ? summary.makerMix.filter((entry) => entry.usd > 0) : [];
  return (
    <SharedTooltipTrigger
      render={<span className="flex h-1.5 w-6.5 shrink-0 overflow-hidden rounded-full bg-muted" />}
      label={gt`Main model: ${{ model: mainName }}. ${plural({ count: summary.modelCount }, { one: part`${{ count: summary.modelCount }} model in all`, other: part`${{ count: summary.modelCount }} models in all` })}`}
    >
      {segments.length === 0 ? (
        <span className={cn("h-full w-full", MAKER_BACKGROUND.other)} />
      ) : (
        segments.map((entry) => (
          <span
            key={entry.maker}
            className={cn("h-full", MAKER_BACKGROUND[entry.maker])}
            style={{ width: `${(entry.usd / total) * 100}%` }}
          />
        ))
      )}
    </SharedTooltipTrigger>
  );
}
