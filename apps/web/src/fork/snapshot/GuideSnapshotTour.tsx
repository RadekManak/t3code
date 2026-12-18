import type { FileDiffMetadata } from "@pierre/diffs";
import { stepTourPosition } from "@t3tools/client-runtime/review-guide-tour";
import type { GuideSnapshotDocument } from "@t3tools/contracts/guideSnapshot";
import { T, Var } from "gt-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

import { GuideProseContext } from "../../components/pullRequest/guide/GuideProse";
import { GuideRail } from "../../components/pullRequest/guide/GuideRail";
import { GuideStop } from "../../components/pullRequest/guide/GuideStop";
import { isEditableFocused } from "~/lib/editableFocus";
import { getRenderablePatch } from "~/lib/diffRendering";

/** Each embedded file section parsed once, by the path the guide names it by. */
function documentFiles(document: GuideSnapshotDocument): ReadonlyMap<string, FileDiffMetadata> {
  const files = new Map<string, FileDiffMetadata>();
  for (const [path, { patch }] of Object.entries(document.files)) {
    const parsed = getRenderablePatch(patch, `guide-snapshot:${path}`);
    const file = parsed?.kind === "files" ? parsed.files[0] : undefined;
    if (file !== undefined) files.set(path, file);
  }
  return files;
}

/** The commit beside its pull request on the forge: `…/pull/12` becomes `…/commit/<sha>`. */
function guideCommitUrl(pullRequestUrl: string, sha: string): string | null {
  const match = /^(https?:\/\/[^/]+\/.+?)\/pull\/\d+\/?$/.exec(pullRequestUrl);
  return match === null ? null : `${match[1]}/commit/${sha}`;
}

/**
 * A shared guide's tour, read-only and offline: the stops and the diff they carry, with no
 * comments, questions to ask, files to open, or unchanged lines to load. The share dialog
 * previews it in the same component the published page renders.
 */
export function GuideSnapshotTour({
  document,
  autoFocus = false,
}: {
  readonly document: GuideSnapshotDocument;
  readonly autoFocus?: boolean;
}) {
  const [files] = useState(() => documentFiles(document));
  const [position, setPosition] = useState(0);
  const [seen, setSeen] = useState<ReadonlySet<number>>(new Set());
  const [railOpen, setRailOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const { guide, pullRequest } = document;
  const stopCount = guide.stops.length;
  const stop = guide.stops[position] ?? null;
  const commitUrl = guideCommitUrl(pullRequest.url, guide.headSha);

  const goTo = (next: number) => {
    if (next > position) setSeen((current) => new Set(current).add(position));
    setPosition(next);
    setRailOpen(false);
    scrollRef.current?.scrollTo({ top: 0 });
  };
  const step = (delta: 1 | -1) => goTo(stepTourPosition(position, delta, stopCount));
  const stepFromKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.shiftKey || isEditableFocused(event.target)) return;
    const key = event.key.toLowerCase();
    if (key !== "j" && key !== "k") return;
    event.preventDefault();
    step(key === "j" ? 1 : -1);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus into the tour once so J and K work on a page that just opened
  useEffect(() => {
    if (autoFocus) scrollRef.current?.focus({ preventScroll: true });
  }, [autoFocus]);
  const rail = <GuideRail stops={guide.stops} position={position} seen={seen} onSelect={goTo} />;

  return (
    <GuideProseContext value="offline">
      <div
        ref={scrollRef}
        tabIndex={-1}
        aria-keyshortcuts="J K"
        onKeyDown={stepFromKey}
        className="@container/guide h-full min-h-0 overflow-y-auto scrollbar-gutter-both outline-none"
      >
        <div className="mx-auto grid max-w-[100rem] gap-6 px-4 py-4 @min-[56rem]/guide:grid-cols-[16rem_minmax(0,1fr)] @min-[90rem]/guide:gap-8 @min-[90rem]/guide:px-6">
          <aside className="sticky top-4 self-start @max-[56rem]/guide:hidden">{rail}</aside>
          <main className="flex min-w-0 flex-col gap-4">
            <p className="min-w-0 truncate text-xs text-muted-foreground">
              <T>
                <a
                  href={pullRequest.url}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-foreground hover:underline"
                >
                  <Var>
                    {pullRequest.title || `${pullRequest.repository}#${pullRequest.number}`}
                  </Var>
                </a>{" "}
                · <Var>{`${pullRequest.repository}#${pullRequest.number}`}</Var> · written for{" "}
                <span className="font-mono">
                  <Var>
                    {commitUrl === null ? (
                      guide.headSha.slice(0, 7)
                    ) : (
                      <a
                        href={commitUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="text-foreground hover:underline"
                      >
                        {guide.headSha.slice(0, 7)}
                      </a>
                    )}
                  </Var>
                </span>
              </T>
            </p>
            {stop === null ? (
              <p className="text-sm text-muted-foreground">
                <T>This change has no files to tour.</T>
              </p>
            ) : (
              <GuideStop
                key={position}
                stop={stop}
                index={position}
                stopCount={stopCount}
                railOpen={railOpen}
                onRailOpenChange={setRailOpen}
                stopList={rail}
                nextTitle={guide.stops[position + 1]?.title ?? null}
                files={files}
                loadDiffFiles={null}
                diffLoading={false}
                commenting={null}
                onStep={step}
                onAsk={null}
                onFinish={null}
                onOpenFile={null}
              />
            )}
          </main>
        </div>
      </div>
    </GuideProseContext>
  );
}
