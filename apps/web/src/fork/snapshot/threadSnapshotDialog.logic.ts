import type {
  ThreadSnapshotFinding,
  ThreadSnapshotFindingKind,
  ThreadSnapshotVariant,
} from "@t3tools/contracts/threadSnapshot";
import {
  countSnapshotMarks,
  resolveSnapshot,
  resolveSnapshotText,
  shapeSnapshot,
  type SnapshotJson,
} from "@t3tools/shared/fork/threadSnapshot";

import { decorateSnapshotSpan } from "./viewer/snapshotSpans";

/** What the owner chose, kept across a re-prepare: finding ids and run ids are stable. */
export interface SnapshotChoices {
  /** Capture options: changing one prepares the draft again. */
  readonly includeToolOutput: boolean;
  readonly includeFiles: boolean;
  readonly includeReasoning: boolean;
  readonly includePlans: boolean;
  /** First and last kept turn, by index in `snapshotTurns`; null keeps them all. */
  readonly range: { readonly start: number; readonly end: number } | null;
  readonly skipped: ReadonlySet<string>;
  /** Findings shown as they are; every other one is hidden. */
  readonly visible: ReadonlySet<string>;
}

export const INITIAL_SNAPSHOT_CHOICES: SnapshotChoices = {
  includeToolOutput: false,
  includeFiles: false,
  includeReasoning: false,
  includePlans: false,
  range: null,
  skipped: new Set(),
  visible: new Set(),
};

type JsonRecord = { readonly [key: string]: SnapshotJson };
const isRecord = (value: SnapshotJson | undefined): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export interface SnapshotTurn {
  readonly runId: string;
  /** The turn's first message, marks resolved as the owner chose. */
  readonly text: string;
}

/** The thread's turns in order: each run's first user message, wherever the document has it. */
export function snapshotTurns(
  document: SnapshotJson,
  variants: ReadonlyArray<ThreadSnapshotVariant>,
  visible: ReadonlySet<string>,
): ReadonlyArray<SnapshotTurn> {
  const first = new Map<string, { readonly position: number; readonly text: string }>();
  const walk = (node: SnapshotJson) => {
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (!isRecord(node)) return;
    const item = node.item;
    if (
      typeof node.position === "number" &&
      isRecord(item) &&
      item.type === "user_message" &&
      typeof item.runId === "string"
    ) {
      const seen = first.get(item.runId);
      if (seen === undefined || node.position < seen.position) {
        first.set(item.runId, {
          position: node.position,
          text: typeof item.text === "string" ? item.text : "",
        });
      }
      return;
    }
    Object.values(node).forEach(walk);
  };
  walk(document);
  return [...first]
    .toSorted(([, left], [, right]) => left.position - right.position)
    .map(([runId, { text }]) => ({
      runId,
      text: resolveSnapshotText(text, variants, visible).replace(/\s+/g, " ").trim(),
    }));
}

export function excludedRunIds(
  turns: ReadonlyArray<SnapshotTurn>,
  choices: Pick<SnapshotChoices, "range" | "skipped">,
): ReadonlySet<string> {
  const { range, skipped } = choices;
  return new Set(
    turns
      .filter(
        (turn, index) =>
          skipped.has(turn.runId) || (range !== null && (index < range.start || index > range.end)),
      )
      .map((turn) => turn.runId),
  );
}

export interface SnapshotPreview {
  /** The document as it would publish, each resolved span decorated. */
  readonly document: SnapshotJson;
  /** Occurrences of each finding left in it. */
  readonly counts: ReadonlyMap<string, number>;
  /** Roughly what the published document weighs, images included. */
  readonly bytes: number;
}

/** The same shape and resolve publishing runs, on the draft as the owner has set it now. */
export function previewSnapshot(input: {
  readonly document: SnapshotJson;
  readonly variants: ReadonlyArray<ThreadSnapshotVariant>;
  readonly assetBytes: Readonly<Record<string, number>>;
  readonly choices: SnapshotChoices;
  readonly excludeRunIds: ReadonlySet<string>;
}): SnapshotPreview {
  const { choices } = input;
  const shaped = shapeSnapshot(input.document, {
    includeToolOutput: choices.includeToolOutput,
    includeReasoning: choices.includeReasoning,
    includePlans: choices.includePlans,
    excludeRunIds: input.excludeRunIds,
  });
  let bytes = new TextEncoder().encode(JSON.stringify(shaped)).length;
  if (isRecord(shaped)) {
    for (const section of ["attachments", "media"] as const) {
      const assets = shaped[section];
      if (!isRecord(assets)) continue;
      for (const key of Object.keys(assets)) bytes += input.assetBytes[`${section}/${key}`] ?? 0;
    }
  }
  return {
    document: resolveSnapshot(shaped, input.variants, choices.visible, decorateSnapshotSpan),
    counts: countSnapshotMarks(shaped, input.variants),
    bytes,
  };
}

const FINDING_KIND_ORDER: ReadonlyArray<ThreadSnapshotFindingKind> = [
  "credential",
  "path",
  "email",
  "ip",
  "hostname",
];

export interface SnapshotValueGroup {
  readonly kind: ThreadSnapshotFindingKind;
  readonly values: ReadonlyArray<{
    readonly finding: ThreadSnapshotFinding;
    readonly count: number;
  }>;
}

/** Findings still in the file, by kind with the riskiest first, the most frequent value first. */
export function snapshotValueGroups(
  findings: ReadonlyArray<ThreadSnapshotFinding>,
  counts: ReadonlyMap<string, number>,
): ReadonlyArray<SnapshotValueGroup> {
  return FINDING_KIND_ORDER.flatMap((kind) => {
    const values = findings
      .filter((finding) => finding.kind === kind)
      .map((finding) => ({ finding, count: counts.get(finding.id) ?? 0 }))
      .filter(({ count }) => count > 0)
      .toSorted((left, right) => right.count - left.count);
    return values.length === 0 ? [] : [{ kind, values }];
  });
}

export function setMembers(
  set: ReadonlySet<string>,
  ids: ReadonlyArray<string>,
  present: boolean,
): ReadonlySet<string> {
  const next = new Set(set);
  for (const id of ids) {
    if (present) next.add(id);
    else next.delete(id);
  }
  return next;
}

// The host ends up in a link people paste elsewhere, so only a plain DNS name counts.
const TUNNEL_HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;

/**
 * Where a snapshot's page is reachable from outside: the T3 Connect tunnel when this server has
 * one, and otherwise the server's own address, which only viewers on its network can open.
 */
export function snapshotPublicLink(input: {
  readonly path: string;
  readonly tunnelHostname: string | undefined;
  readonly httpBaseUrl: string | null;
}): { readonly url: string; readonly downloadUrl: string; readonly viaConnect: boolean } | null {
  const viaConnect =
    input.tunnelHostname !== undefined && TUNNEL_HOSTNAME.test(input.tunnelHostname);
  const base = viaConnect ? `https://${input.tunnelHostname}` : input.httpBaseUrl;
  if (base === null) return null;
  try {
    const page = new URL(input.path, base);
    const download = new URL(page);
    download.searchParams.set("download", "1");
    return { url: page.toString(), downloadUrl: download.toString(), viaConnect };
  } catch {
    return null;
  }
}

export function formatSnapshotBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
