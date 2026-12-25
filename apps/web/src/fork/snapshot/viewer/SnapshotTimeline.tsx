import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ThreadSnapshotDocument } from "@t3tools/contracts/threadSnapshot";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_CONTAIN_SCROLL_FRAGMENT,
  htmlRenderFitHeight,
  htmlRenderThemeMessage,
  readHtmlRenderContentHeight,
} from "@t3tools/shared/htmlRender";
import { useEffect, useRef, useState } from "react";

import { useHtmlRenderTheme } from "~/hooks/useHtmlRenderTheme";
import { useStableCallback } from "~/hooks/useStableCallback";
import type { ChatFileAttachment } from "../../../types";
import type { ExpandedImagePreview } from "../../../components/chat/ExpandedImagePreview";
import { HostImageUrlContext } from "../../../components/chat/hostImageUrl";
import { ReadOnlyThreadTimeline } from "../../../components/chat/ReadOnlyThreadTimeline";
import type { TimelineRow } from "../../../components/chat/timelineRowContext";
import { attachmentUrlCache, replaySnapshot, snapshotTurnItemSource } from "./snapshotSource";

const ignore = () => {};

/**
 * A snapshot document as the guest page would show its thread: the published viewer and the
 * review sheet's preview both draw it here, so they cannot show it differently.
 */
export function SnapshotTimeline({
  doc,
  threadKey,
  attachmentUrl,
  hostImageUrl,
  onImageExpand = ignore,
  onFileOpen = ignore,
}: {
  readonly doc: ThreadSnapshotDocument;
  /** Holds no ":", so the timeline finds no environment thread behind it. */
  readonly threadKey: string;
  readonly attachmentUrl: (attachmentId: string) => string | undefined;
  readonly hostImageUrl: (path: string) => string;
  readonly onImageExpand?: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen?: (file: ChatFileAttachment) => void;
}) {
  const stream = replaySnapshot(doc);
  const turnItemSource = snapshotTurnItemSource(doc);
  const [cachedUrls] = useState(attachmentUrlCache);
  const attachmentUrls = (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) =>
    cachedUrls(items, attachmentUrl);
  const renderHtml = useStableCallback((row: Extract<TimelineRow, { kind: "html-render" }>) => {
    const render = doc.renders[row.id];
    return render ? <SnapshotHtmlRender html={render.html} row={row} /> : null;
  });
  if (stream.projection === null) return null;
  return (
    <HostImageUrlContext value={hostImageUrl}>
      <ReadOnlyThreadTimeline
        threadKey={threadKey}
        projection={stream.projection}
        historyControls={undefined}
        turnItemSource={turnItemSource}
        attachmentUrls={attachmentUrls}
        onImageExpand={onImageExpand}
        onFileOpen={onFileOpen}
        renderHtmlRender={renderHtml}
      >
        {() => <div className="chat-content-lane shrink-0 px-4 pb-4" />}
      </ReadOnlyThreadTimeline>
    </HostImageUrlContext>
  );
}

/** The recorded render in a sandboxed frame; `srcdoc` needs no route to fetch it from. */
function SnapshotHtmlRender({
  html,
  row,
}: {
  readonly html: string;
  readonly row: Extract<TimelineRow, { kind: "html-render" }>;
}) {
  const theme = useHtmlRenderTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [contentHeight, setContentHeight] = useState<number>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the sandboxed iframe's theme in step with the page's
  useEffect(() => {
    frameRef.current?.contentWindow?.postMessage(htmlRenderThemeMessage(theme), "*");
  }, [theme]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to the iframe's height reports for as long as it is mounted
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frameRef.current?.contentWindow) return;
      const height = readHtmlRenderContentHeight(event.data);
      if (height !== undefined) setContentHeight(height);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  return (
    <div
      style={{
        height: htmlRenderFitHeight(row.htmlRender, HTML_RENDER_COLUMN_WIDTH, contentHeight),
      }}
    >
      <iframe
        ref={frameRef}
        srcDoc={html}
        title={row.htmlRender.title}
        sandbox="allow-scripts"
        data-contain={HTML_RENDER_CONTAIN_SCROLL_FRAGMENT}
        onLoad={() =>
          frameRef.current?.contentWindow?.postMessage(htmlRenderThemeMessage(theme), "*")
        }
        className="block size-full rounded-lg border border-border"
      />
    </div>
  );
}
