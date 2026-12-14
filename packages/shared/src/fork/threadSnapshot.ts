import type { ThreadSnapshotVariant } from "@t3tools/contracts/threadSnapshot";

/**
 * A snapshot draft is the captured thread as encoded JSON, with each value a finding names
 * replaced by a mark. The server publishes, and the review sheet previews, by running the same
 * two steps on it: `shapeSnapshot` drops what the owner left out, then `resolveSnapshot` turns
 * every mark into its value or its replacement. One path, so the preview is the file.
 */

export type SnapshotJson =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<SnapshotJson>
  | { readonly [key: string]: SnapshotJson };
type JsonRecord = { readonly [key: string]: SnapshotJson };

const SNAPSHOT_MARK_OPEN = "";
const SNAPSHOT_MARK_CLOSE = "";
const MARK = /(\d+)/g;

export const snapshotMark = (variantIndex: number) =>
  `${SNAPSHOT_MARK_OPEN}${variantIndex}${SNAPSHOT_MARK_CLOSE}`;

const isRecord = (value: SnapshotJson | undefined): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const without = (record: JsonRecord, keys: ReadonlyArray<string>): JsonRecord =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));

export interface SnapshotShapeOptions {
  readonly includeToolOutput: boolean;
  readonly includeReasoning: boolean;
  readonly includePlans: boolean;
  readonly excludeRunIds: ReadonlySet<string>;
}

const SECTIONS_BY_ITEM = ["items", "commandOutputs", "renders"] as const;

/** A turn item, wherever the document holds a copy of one. */
const isTurnItem = (node: JsonRecord) =>
  typeof node.id === "string" && typeof node.type === "string" && "runId" in node;

const isExcludedRun = (node: JsonRecord, excluded: ReadonlySet<string>) =>
  typeof node.runId === "string" && excluded.has(node.runId);

/**
 * Narrows the document to what the owner chose. It works by the `type` each turn item carries,
 * so every copy of an item (the opening window, history pages, expanded-row detail) is shaped
 * alike, and drops every record that belongs to a left-out turn.
 */
export function shapeSnapshot(document: SnapshotJson, options: SnapshotShapeOptions): SnapshotJson {
  const excluded = options.excludeRunIds;
  const droppedItems = new Set<string>();
  const droppedAttachments = new Set<string>();
  const keptAttachments = new Set<string>();

  const attachmentIds = (item: JsonRecord) =>
    Array.isArray(item.attachments)
      ? item.attachments.flatMap((entry) =>
          isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [],
        )
      : [];

  const shapeItem = (item: JsonRecord): JsonRecord => {
    switch (item.type) {
      case "reasoning":
        return options.includeReasoning ? item : { ...item, text: "" };
      case "proposed_plan":
        return options.includePlans ? item : { ...item, markdown: "" };
      case "todo_list":
        return options.includePlans ? item : { ...without(item, ["explanation"]), steps: [] };
      case "command_execution":
      case "dynamic_tool":
        return options.includeToolOutput ? item : without(item, ["output", "outputOmitted"]);
      case "file_search":
      case "web_search":
        return options.includeToolOutput ? item : without(item, ["results"]);
      default:
        break;
    }
    // A plan artifact on the thread projection, kept beside the turn items that show it.
    if (!options.includePlans && item.kind === "proposed_plan") return { ...item, markdown: "" };
    if (!options.includePlans && item.kind === "todo_list") {
      return { ...without(item, ["explanation"]), steps: [] };
    }
    return item;
  };

  const walk = (node: SnapshotJson, parentKey: string | undefined): SnapshotJson => {
    if (Array.isArray(node)) {
      return node.flatMap((child) => {
        if (isRecord(child) && excluded.size > 0) {
          const run =
            parentKey === "runs" && typeof child.id === "string" && excluded.has(child.id);
          if (run || isExcludedRun(child, excluded)) {
            if (isTurnItem(child)) droppedItems.add(child.id as string);
            for (const id of attachmentIds(child)) droppedAttachments.add(id);
            return [];
          }
          // A projected row wraps its item: `{ position, item: { runId, … } }`.
          if (isRecord(child.item) && isExcludedRun(child.item, excluded)) {
            if (typeof child.item.id === "string") droppedItems.add(child.item.id);
            for (const id of attachmentIds(child.item)) droppedAttachments.add(id);
            return [];
          }
        }
        return [walk(child, parentKey)];
      });
    }
    if (!isRecord(node)) return node;
    if (excluded.size > 0 && !isExcludedRun(node, excluded)) {
      for (const id of attachmentIds(node)) keptAttachments.add(id);
    }
    return Object.fromEntries(
      Object.entries(shapeItem(node)).map(([key, value]) => [key, walk(value, key)]),
    );
  };

  const shaped = walk(document, undefined);
  if (!isRecord(shaped)) return shaped;
  const section = (name: string): JsonRecord => {
    const value = shaped[name];
    return isRecord(value) ? value : {};
  };
  const keep = (record: JsonRecord, drop: (key: string) => boolean): JsonRecord =>
    Object.fromEntries(Object.entries(record).filter(([key]) => !drop(key)));
  const result: Record<string, SnapshotJson> = { ...shaped };
  for (const name of SECTIONS_BY_ITEM) {
    result[name] = keep(section(name), (id) => droppedItems.has(id));
  }
  if (!options.includeToolOutput) {
    result.commandOutputs = {};
    result.renders = {};
  }
  result.attachments = keep(
    section("attachments"),
    (id) => droppedAttachments.has(id) && !keptAttachments.has(id),
  );
  if (excluded.size > 0) {
    // A host image goes with the replies that still show it.
    const text = JSON.stringify([result.stream, result.history, result.items]);
    result.media = keep(
      section("media"),
      (key) => !text.includes(JSON.stringify(key).slice(1, -1)),
    );
  }
  return result;
}

/** `resolveSnapshot` for one string. */
export function resolveSnapshotText(
  text: string,
  variants: ReadonlyArray<ThreadSnapshotVariant>,
  visible: ReadonlySet<string>,
  decorate?: (text: string, variantIndex: number) => string,
): string {
  if (!text.includes(SNAPSHOT_MARK_OPEN)) return text;
  return text.replace(MARK, (_, index: string) => {
    const variant = variants[Number(index)];
    if (variant === undefined) return "";
    const out = visible.has(variant.findingId) ? variant.original : variant.replacement;
    return decorate === undefined ? out : decorate(out, Number(index));
  });
}

/**
 * Replaces every mark: with the value when its finding is in `visible`, else with the
 * replacement. `decorate` sees each resolved span of a string value, for a preview to tag it;
 * keys stay plain so lookups by them still match.
 */
export function resolveSnapshot(
  document: SnapshotJson,
  variants: ReadonlyArray<ThreadSnapshotVariant>,
  visible: ReadonlySet<string>,
  decorate?: (text: string, variantIndex: number) => string,
): SnapshotJson {
  const walk = (node: SnapshotJson): SnapshotJson => {
    if (typeof node === "string") return resolveSnapshotText(node, variants, visible, decorate);
    if (Array.isArray(node)) return node.map(walk);
    if (!isRecord(node)) return node;
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [
        resolveSnapshotText(key, variants, visible),
        walk(value),
      ]),
    );
  };
  return walk(document);
}

/** How many times each finding's marks appear in `document`. */
export function countSnapshotMarks(
  document: SnapshotJson,
  variants: ReadonlyArray<ThreadSnapshotVariant>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  const count = (text: string) => {
    if (!text.includes(SNAPSHOT_MARK_OPEN)) return;
    for (const match of text.matchAll(MARK)) {
      const variant = variants[Number(match[1])];
      if (variant) counts.set(variant.findingId, (counts.get(variant.findingId) ?? 0) + 1);
    }
  };
  const walk = (node: SnapshotJson) => {
    if (typeof node === "string") count(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (isRecord(node)) {
      for (const [key, value] of Object.entries(node)) {
        count(key);
        walk(value);
      }
    }
  };
  walk(document);
  return counts;
}
