import type { ThreadSnapshotVariant } from "@t3tools/contracts/threadSnapshot";

/** How a span reads: a hidden value's `‹…›` pill, a rewritten path, or a value left visible. */
export type SnapshotSpanLook = "pill" | "rewrite" | "shown";

/** A span found in a page's text: where it is, and which variant it is when tagged. */
export interface SnapshotSpanMatch {
  readonly start: number;
  readonly end: number;
  readonly look: SnapshotSpanLook;
  readonly variantIndex: number | null;
}

const SNAPSHOT_PILL = /‹(?:path|ip|host|email|secret|user)›/g;
const IS_PILL = /^‹(?:path|ip|host|email|secret|user)›$/;

/** The `‹…›` placeholders a published file reads as where values were hidden. */
export function pillSpans(text: string): ReadonlyArray<SnapshotSpanMatch> {
  return [...text.matchAll(SNAPSHOT_PILL)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    look: "pill" as const,
    variantIndex: null,
  }));
}

/**
 * A preview tags each resolved span with invisible characters: the variant index in binary,
 * then the text. Rendering keeps them, so the page can find every span in its own text.
 */
const DECORATED_SPAN = /⁣([​‌]+)⁤([^⁢⁣]*)⁢/g;

export const decorateSnapshotSpan = (text: string, variantIndex: number) =>
  `⁣${variantIndex.toString(2).replaceAll("0", "​").replaceAll("1", "‌")}⁤${text}⁢`;

export const stripSnapshotDecoration = (text: string) => text.replace(DECORATED_SPAN, "$2");

// Where a hidden project root leaves nothing, the relative path after it carries the span.
const PATH_TAIL = /^[^\s"'`<>()[\]{},;|⁢⁣]+/;

export function previewSpans(
  text: string,
  variants: ReadonlyArray<ThreadSnapshotVariant>,
  visible: ReadonlySet<string>,
): ReadonlyArray<SnapshotSpanMatch> {
  return [...text.matchAll(DECORATED_SPAN)].flatMap((match) => {
    const bits = match[1] ?? "";
    const variantIndex = Number.parseInt(bits.replaceAll("​", "0").replaceAll("‌", "1"), 2);
    const variant = variants[variantIndex];
    if (variant === undefined) return [];
    const look: SnapshotSpanLook = visible.has(variant.findingId)
      ? "shown"
      : IS_PILL.test(variant.replacement)
        ? "pill"
        : "rewrite";
    const start = match.index + bits.length + 2;
    const end = start + (match[2] ?? "").length;
    if (end > start) return [{ start, end, look, variantIndex }];
    const after = match.index + match[0].length;
    const tail = after + (PATH_TAIL.exec(text.slice(after, after + 4096))?.[0].length ?? 0);
    return tail > after ? [{ start: after, end: tail, look, variantIndex }] : [];
  });
}
