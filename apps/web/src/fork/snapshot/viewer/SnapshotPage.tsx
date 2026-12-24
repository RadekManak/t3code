import { T, useGT } from "gt-react";
import { DownloadIcon } from "lucide-react";
import { useEffect, useState } from "react";

import type { GuideSnapshotDocument } from "@t3tools/contracts/guideSnapshot";
import type { ThreadSnapshotDocument } from "@t3tools/contracts/threadSnapshot";
import { useStableCallback } from "~/hooks/useStableCallback";
import { Button } from "../../../components/ui/button";
import type { ExpandedImagePreview } from "../../../components/chat/ExpandedImagePreview";
import { GuideSnapshotTour } from "../GuideSnapshotTour";
import { SnapshotHighlightStyle, useSnapshotHighlights } from "./snapshotHighlights";
import { pillSpans } from "./snapshotSpans";
import { openDataUri, readSnapshotDocument } from "./snapshotSource";
import { SnapshotTimeline } from "./SnapshotTimeline";

/** The guest page's thread, replayed from the recording in this file: no network, no composer. */
export function SnapshotPage() {
  const [loaded] = useState(() => {
    try {
      return { doc: readSnapshotDocument() } as const;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) } as const;
    }
  });
  if ("error" in loaded) {
    return (
      <div className="m-auto max-w-sm p-6 text-center text-sm">
        <p className="font-medium">
          <T>This snapshot cannot be opened</T>
        </p>
        <p className="text-xs text-muted-foreground">{loaded.error}</p>
      </div>
    );
  }
  return loaded.doc.kind === "guide" ? (
    <SnapshotGuide doc={loaded.doc.doc} />
  ) : (
    <SnapshotThread doc={loaded.doc.doc} />
  );
}

function SnapshotHeader({
  title,
  capturedAt,
}: {
  readonly title: string;
  readonly capturedAt: string;
}) {
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the browser tab title (the DOM) in step with the page title
  useEffect(() => {
    document.title = title;
  }, [title]);
  // A copy opened from disk is already the download.
  const served = window.location.protocol !== "file:";
  return (
    <header className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2">
      <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums max-sm:hidden">
        {gt`Read-only · ${{ capturedAt: new Date(capturedAt).toLocaleString() }}`}
      </span>
      {served ? (
        <Button size="xs" variant="outline" render={<a href="?download=1" download />}>
          <DownloadIcon />
          <T context="verb, save the page as a file">Download</T>
        </Button>
      ) : null}
    </header>
  );
}

function SnapshotGuide({ doc }: { readonly doc: GuideSnapshotDocument }) {
  const gt = useGT();
  return (
    <>
      <SnapshotHeader
        title={gt`Review guide: ${{ title: doc.pullRequest.title || `${doc.pullRequest.repository}#${doc.pullRequest.number}` }}`}
        capturedAt={doc.capturedAt}
      />
      <div className="flex min-h-0 flex-1 flex-col">
        <GuideSnapshotTour document={doc} autoFocus />
      </div>
    </>
  );
}

function SnapshotThread({ doc }: { readonly doc: ThreadSnapshotDocument }) {
  const gt = useGT();
  const view = doc.stream.find((event) => event.type === "view");
  const title = (view?.type === "view" ? view.view.title : "") || gt`Shared thread`;
  const [timeline, setTimeline] = useState<HTMLElement | null>(null);
  useSnapshotHighlights(timeline, pillSpans);
  const hostImageUrl = useStableCallback((path: string) => doc.media[path]?.dataUri ?? "");
  const attachmentUrl = useStableCallback(
    (attachmentId: string) => doc.attachments[attachmentId]?.dataUri,
  );
  const openFile = useStableCallback((file: { readonly id: string; readonly name?: string }) => {
    const asset = doc.attachments[file.id];
    if (asset)
      openDataUri(asset.dataUri, asset.mimeType.startsWith("image/") ? undefined : asset.name);
  });
  const openImage = useStableCallback((preview: ExpandedImagePreview) => {
    const src = preview.images[preview.index]?.src;
    if (src?.startsWith("data:")) openDataUri(src);
  });
  return (
    <>
      <SnapshotHighlightStyle />
      <SnapshotHeader title={title} capturedAt={doc.capturedAt} />
      {/* Lanes take the header's gutter here, so the scrollbar stays at the viewport edge. */}
      <div ref={setTimeline} className="flex min-h-0 flex-1 flex-col [&_.chat-content-lane]:px-4">
        <SnapshotTimeline
          doc={doc}
          threadKey="snapshot"
          attachmentUrl={attachmentUrl}
          hostImageUrl={hostImageUrl}
          onImageExpand={openImage}
          onFileOpen={openFile}
        />
      </div>
    </>
  );
}
