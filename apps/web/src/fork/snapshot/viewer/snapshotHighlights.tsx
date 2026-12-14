import { useEffect } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import type { SnapshotSpanLook, SnapshotSpanMatch } from "./snapshotSpans";

const HIGHLIGHT_NAMES: Record<SnapshotSpanLook, string> = {
  pill: "t3-snapshot-pill",
  rewrite: "t3-snapshot-rewrite",
  shown: "t3-snapshot-shown",
};

/**
 * Text is drawn with the CSS Custom Highlight API, so neither the timeline's markup nor its
 * virtualized rows need to know about the spans.
 */
export function SnapshotHighlightStyle() {
  return (
    <style href="t3-snapshot-highlights" precedence="default">{`
::highlight(${HIGHLIGHT_NAMES.pill}) {
  background-color: color-mix(in srgb, var(--color-muted-foreground) 16%, transparent);
  color: var(--color-muted-foreground);
}
::highlight(${HIGHLIGHT_NAMES.rewrite}) {
  text-decoration: underline dotted color-mix(in srgb, currentColor 50%, transparent);
  text-underline-offset: 3px;
}
::highlight(${HIGHLIGHT_NAMES.shown}) {
  background-color: color-mix(in srgb, var(--color-warning) 22%, transparent);
}
`}</style>
  );
}

interface FoundSpan {
  readonly range: Range;
  readonly variantIndex: number | null;
}

const supportsHighlights = () =>
  typeof Highlight !== "undefined" && typeof CSS !== "undefined" && "highlights" in CSS;

/**
 * Highlights the spans `find` reports in the text under `container`, and keeps them current as
 * rows mount, expand or change. A click on a tagged span calls `onToggle` instead of reaching
 * the row under it.
 */
export function useSnapshotHighlights(
  container: HTMLElement | null,
  find: (text: string) => ReadonlyArray<SnapshotSpanMatch>,
  onToggle?: (variantIndex: number) => void,
) {
  const findSpans = useStableCallback(find);
  const toggle = useStableCallback((variantIndex: number) => onToggle?.(variantIndex));
  const interactive = onToggle !== undefined;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the rendered DOM text into CSS highlight ranges, which React does not own
  useEffect(() => {
    if (container === null) return;
    let spans: ReadonlyArray<FoundSpan> = [];
    let frame = 0;

    const build = () => {
      frame = 0;
      const nodes: Array<Text> = [];
      const starts: Array<number> = [];
      let text = "";
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        nodes.push(node as Text);
        starts.push(text.length);
        text += node.nodeValue ?? "";
      }
      let cursor = 0;
      const locate = (offset: number, isEnd: boolean): [Text, number] | null => {
        while (cursor < nodes.length) {
          const length = nodes[cursor]!.length;
          const start = starts[cursor]!;
          if (isEnd ? offset <= start + length : offset < start + length) {
            return [nodes[cursor]!, offset - start];
          }
          cursor += 1;
        }
        return null;
      };
      const groups: Record<SnapshotSpanLook, Array<Range>> = { pill: [], rewrite: [], shown: [] };
      const found: Array<FoundSpan> = [];
      for (const match of findSpans(text)) {
        if (match.end <= match.start) continue;
        const from = locate(match.start, false);
        const to = from && locate(match.end, true);
        if (!from || !to) break;
        const range = document.createRange();
        range.setStart(from[0], from[1]);
        range.setEnd(to[0], to[1]);
        groups[match.look].push(range);
        found.push({ range, variantIndex: match.variantIndex });
      }
      spans = found;
      if (!supportsHighlights()) return;
      for (const look of Object.keys(groups) as Array<SnapshotSpanLook>) {
        CSS.highlights.set(HIGHLIGHT_NAMES[look], new Highlight(...groups[look]));
      }
    };
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(build);
    };

    const spanAt = (event: MouseEvent) =>
      spans.find(
        (span) =>
          span.variantIndex !== null &&
          Array.from(span.range.getClientRects()).some(
            (rect) =>
              event.clientX >= rect.left &&
              event.clientX <= rect.right &&
              event.clientY >= rect.top &&
              event.clientY <= rect.bottom,
          ),
      );
    const onClick = (event: MouseEvent) => {
      const span = spanAt(event);
      if (span?.variantIndex == null) return;
      event.preventDefault();
      event.stopPropagation();
      toggle(span.variantIndex);
    };
    let hoverFrame = 0;
    const onPointerMove = (event: PointerEvent) => {
      if (hoverFrame !== 0) return;
      hoverFrame = requestAnimationFrame(() => {
        hoverFrame = 0;
        container.style.cursor = spanAt(event) ? "pointer" : "";
      });
    };

    const observer = new MutationObserver(schedule);
    observer.observe(container, { subtree: true, childList: true, characterData: true });
    build();
    if (interactive) {
      container.addEventListener("click", onClick, true);
      container.addEventListener("pointermove", onPointerMove);
    }
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(hoverFrame);
      container.removeEventListener("click", onClick, true);
      container.removeEventListener("pointermove", onPointerMove);
      container.style.cursor = "";
      if (supportsHighlights()) {
        for (const name of Object.values(HIGHLIGHT_NAMES)) CSS.highlights.delete(name);
      }
    };
  }, [container, findSpans, toggle, interactive]);
}
