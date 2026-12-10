import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsSection } from "../../components/chat/ThreadDetailsSection";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { CostAmount, MakerDot } from "./CostParts";
import { modelDisplayName } from "./modelNames";
import { useThreadCostDetail } from "./threadCostState";

/** `Cost  last turn $0.31  $2.42 ›`, opening to the split by model and by delegate. */
export function ThreadDetailsCost({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const detail = useThreadCostDetail({ environmentId, threadId });
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  if (detail == null || detail.runs.length === 0) return null;

  const lastRun = detail.runs.at(-1);
  const flags = { unpriced: detail.unpriced, partial: detail.partial };
  const shortRuns = detail.runs.filter((run) => run.partial || run.unpriced).length;
  const runCount = detail.runs.length;
  const partialLabel =
    shortRuns > 0
      ? gt`At least this much. ${plural({ count: shortRuns }, { one: part`${{ count: shortRuns }} of ${{ total: runCount }} turns has`, other: part`${{ count: shortRuns }} of ${{ total: runCount }} turns have` })} usage with no price or reported without its subagents.`
      : undefined;
  const widest = Math.max(0, ...detail.byModel.map((entry) => entry.usd));
  const delegateCount = detail.delegates.length;

  return (
    <ThreadDetailsSection
      headingId="thread-details-cost-heading"
      title={gt`Cost`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="text-xs">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2.5 py-1 text-left hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <span className="text-muted-foreground">{gt`Cost`}</span>
          {lastRun !== undefined ? (
            <span className="min-w-0 truncate text-muted-foreground/80">
              {gt`last turn`}{" "}
              <CostAmount
                usd={lastRun.usd}
                flags={{ unpriced: lastRun.unpriced, partial: lastRun.partial }}
              />
            </span>
          ) : null}
          <CostAmount
            usd={detail.ownUsd + detail.delegatesUsd}
            flags={flags}
            {...(partialLabel ? { partialLabel } : {})}
            className="ms-auto shrink-0 font-medium text-foreground"
          />
          {expanded ? (
            <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          )}
        </button>
        {expanded ? (
          <div className="mt-1 flex flex-col gap-2 px-2.5 pb-1">
            {detail.byModel.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-2xs font-medium text-muted-foreground">{gt`By model`}</span>
                {detail.byModel.map((entry) => (
                  <div
                    key={entry.model}
                    className="grid grid-cols-[minmax(0,1fr)_3rem_auto] items-center gap-2"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <MakerDot model={entry.model} />
                      <span className="truncate">{modelDisplayName(providers, entry.model)}</span>
                      <span className="shrink-0 text-muted-foreground/70">
                        {gt`${plural({ count: entry.turns }, { one: part`${{ count: entry.turns }} turn`, other: part`${{ count: entry.turns }} turns` })}`}
                      </span>
                    </span>
                    <span aria-hidden className="h-1 overflow-hidden rounded-full bg-muted">
                      <span
                        className="block h-full rounded-full bg-muted-foreground/50"
                        style={{ width: `${widest > 0 ? (entry.usd / widest) * 100 : 0}%` }}
                      />
                    </span>
                    <CostAmount
                      usd={entry.usd}
                      flags={{ unpriced: entry.unpriced, partial: entry.partial }}
                    />
                  </div>
                ))}
              </div>
            ) : null}
            {delegateCount > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-2xs font-medium text-muted-foreground">
                  {gt`${plural({ count: delegateCount }, { one: part`${{ count: delegateCount }} delegate`, other: part`${{ count: delegateCount }} delegates` })}`}
                </span>
                {detail.delegates.map((delegate) => (
                  <div key={delegate.threadId} className="flex min-w-0 items-center gap-1.5">
                    {delegate.model ? <MakerDot model={delegate.model} /> : null}
                    <span className="min-w-0 truncate">{delegate.title}</span>
                    {delegate.model ? (
                      <span className="shrink-0 text-muted-foreground/70">
                        {modelDisplayName(providers, delegate.model)}
                      </span>
                    ) : null}
                    <CostAmount usd={delegate.usd} flags={delegate} className="ms-auto shrink-0" />
                  </div>
                ))}
              </div>
            ) : null}
            <div className="flex flex-col gap-0.5 border-t border-border/60 pt-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">{gt`This thread`}</span>
                <CostAmount
                  usd={detail.ownUsd}
                  flags={flags}
                  {...(partialLabel ? { partialLabel } : {})}
                />
              </div>
              {delegateCount > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">{gt`Delegates`}</span>
                  <CostAmount
                    usd={detail.delegatesUsd}
                    flags={{ unpriced: false, partial: false }}
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
