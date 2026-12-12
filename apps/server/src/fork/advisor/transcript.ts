import type {
  OrchestrationV2ProviderTurnTokenUsage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { CODEX_SUBSCRIPTION_ROUTE } from "@t3tools/shared/fork/compactionMessage";
import { historicalMessage } from "@t3tools/provider-core/server/handoffBudget";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";

/** The turn item kinds a context handoff carries; tool calls and reasoning stay out. */
export const ADVISOR_TRANSCRIPT_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "error",
  "run_interrupt_result",
  "file_change",
  "proposed_plan",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

// Every turn's input is capped at 120k characters; bytes never undercount characters.
const ADVISOR_MESSAGE_MAX_BYTES = 116_000;

const NO_CURSOR = "none";
// Only the closing marker lines count, so markers quoted inside a transcript are ignored.
const MARKER_TAIL =
  /<!-- t3-advisor v1 target=(\S+) -->\n<!-- t3-advisor cursor=(\S+)(?: pending=(\S+))? -->\s*$/u;

export interface AdvisorTargetRef {
  readonly providerInstanceId: string;
  readonly model: string;
}

/** The newest finished item the advisor saw, and older items that were still unfinished then. */
export interface AdvisorCursor {
  readonly last: string | null;
  readonly pending: ReadonlyArray<string>;
}

const targetKey = (target: AdvisorTargetRef) => `${target.providerInstanceId}/${target.model}`;

export const advisorIdentityMarker = (target: AdvisorTargetRef): string =>
  `<!-- t3-advisor v1 target=${targetKey(target)} -->`;

export const advisorCursorMarker = (cursor: AdvisorCursor): string =>
  `<!-- t3-advisor cursor=${cursor.last ?? NO_CURSOR}${
    cursor.pending.length === 0
      ? ""
      : ` pending=${cursor.pending.map(encodeURIComponent).join(",")}`
  } -->`;

function parseAdvisorTail(text: string) {
  const match = MARKER_TAIL.exec(text);
  if (match === null) return undefined;
  return {
    target: match[1]!,
    cursor: {
      last: match[2] === NO_CURSOR ? null : match[2]!,
      pending: match[3] === undefined ? [] : match[3].split(",").map(decodeURIComponent),
    } satisfies AdvisorCursor,
  };
}

export const isAdvisorMessage = (text: string, target?: AdvisorTargetRef): boolean => {
  const tail = parseAdvisorTail(text);
  return tail !== undefined && (target === undefined || tail.target === targetKey(target));
};

/** The cursor closing an advisor message; undefined when `text` is not one. */
export const parseAdvisorCursor = (text: string): AdvisorCursor | undefined =>
  parseAdvisorTail(text)?.cursor;

const TERMINAL_ITEM_STATUSES = new Set<OrchestrationV2TurnItem["status"]>([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export const isFinishedItem = (item: OrchestrationV2TurnItem) =>
  TERMINAL_ITEM_STATUSES.has(item.status);

/** Transcript kinds, oldest first, including items still streaming. */
export function transcriptItems(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const kinds = new Set<string>(ADVISOR_TRANSCRIPT_ITEM_TYPES);
  return items
    .filter((item) => kinds.has(item.type))
    .toSorted((a, b) => a.ordinal - b.ordinal || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Items can finish out of order, so ones still running behind the newest finished item stay pending. */
export function advisorCursor(items: ReadonlyArray<OrchestrationV2TurnItem>): AdvisorCursor {
  const lastIndex = items.findLastIndex(isFinishedItem);
  if (lastIndex === -1) return { last: null, pending: [] };
  return {
    last: items[lastIndex]!.id,
    pending: items
      .slice(0, lastIndex)
      .filter((item) => !isFinishedItem(item))
      .map(({ id }) => id),
  };
}

/** Finished items the advisor has not seen; undefined when the cursor item is gone, as after `/clear`. */
export function itemsAfterCursor(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  cursor: AdvisorCursor,
): ReadonlyArray<OrchestrationV2TurnItem> | undefined {
  if (cursor.last === null) return items.filter(isFinishedItem);
  const index = items.findIndex((item) => item.id === cursor.last);
  if (index === -1) return undefined;
  const pending = new Set(cursor.pending);
  return items.filter(
    (item, position) => isFinishedItem(item) && (position > index || pending.has(item.id)),
  );
}

const byteLength = (text: string): number => Buffer.byteLength(text);

function tailBytes(text: string, maxBytes: number): string {
  if (byteLength(text) <= maxBytes) return text;
  return Buffer.from(text).subarray(-Math.max(0, maxBytes)).toString().replace(/^�+/u, "");
}

function tailChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = maxChars <= 0 ? "" : text.slice(-maxChars).replace(/^[\uDC00-\uDFFF]/u, "");
  return `[truncated]\n${tail}`;
}

function renderTranscriptItem(
  item: OrchestrationV2TurnItem,
  commandOutputChars: number,
): string | null {
  if (item.type === "command_execution") {
    const exit =
      item.exitCode === undefined || item.exitCode === null ? "" : `, exit ${item.exitCode}`;
    const output = item.output?.trim()
      ? `\n${tailChars(item.output.trimEnd(), commandOutputChars)}`
      : "";
    return `[command${exit}${item.status === "completed" ? "" : `, ${item.status}`}]\n$ ${item.input}${output}`;
  }
  const message = historicalMessage(item);
  if (message === null || message.text.trim() === "") return null;
  const label =
    item.type === "user_message"
      ? "user"
      : item.type === "assistant_message"
        ? "assistant"
        : item.type === "run_interrupt_result"
          ? "interrupted"
          : item.type === "file_change"
            ? "file change"
            : item.type === "proposed_plan"
              ? "plan"
              : "error";
  // Quote links expand to JSON when a turn is sent, past the size this budget measured.
  return `[${label}]\n${assistantCitationsToPlainText(message.text).trim()}`;
}

const SEPARATOR = "\n\n";
const omittedNote = (count: number) => `Earlier history omitted (${count} items).`;

/**
 * The newest items that fit `maxBytes`, oldest first. An oldest kept item that is too large
 * alone keeps its tail, since results and verdicts come last.
 */
export function renderTranscript(input: {
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly maxBytes: number;
  readonly commandOutputChars: number;
}): { readonly text: string; readonly included: number; readonly omitted: number } {
  const rendered = input.items.flatMap((item) => {
    const text = renderTranscriptItem(item, input.commandOutputChars);
    return text === null ? [] : [text];
  });
  // Room for the note even when everything ends up fitting keeps the loop single-pass.
  const budget = input.maxBytes - byteLength(omittedNote(rendered.length) + SEPARATOR);
  const kept: string[] = [];
  let used = 0;
  for (let index = rendered.length - 1; index >= 0; index -= 1) {
    const text = rendered[index]!;
    const cost = byteLength(text) + (kept.length === 0 ? 0 : SEPARATOR.length);
    if (used + cost <= budget) {
      kept.push(text);
      used += cost;
      continue;
    }
    const room = budget - used - (kept.length === 0 ? 0 : SEPARATOR.length);
    if (kept.length === 0 && room > 200) {
      const header = text.slice(0, text.indexOf("\n") + 1);
      kept.push(
        `${header}[truncated]\n${tailBytes(text.slice(header.length), room - byteLength(header) - 12)}`,
      );
    }
    break;
  }
  kept.reverse();
  const omitted = rendered.length - kept.length;
  const body = kept.join(SEPARATOR);
  return {
    text:
      omitted === 0
        ? body
        : body === ""
          ? omittedNote(omitted)
          : `${omittedNote(omitted)}${SEPARATOR}${body}`,
    included: kept.length,
    omitted,
  };
}

/** Warm only while the advisor's last turn is still in its provider's prompt cache. */
export function advisorContextMode(input: {
  readonly reuseWarmContext: boolean;
  readonly lastTaskStatus: string | undefined;
  readonly delta: ReadonlyArray<OrchestrationV2TurnItem> | undefined;
  readonly usage:
    | Pick<OrchestrationV2ProviderTurnTokenUsage, "firstCacheRequest" | "promptCacheDeadline">
    | undefined;
  readonly nowMs: number;
}): "warm" | "cold" {
  if (!input.reuseWarmContext || input.lastTaskStatus !== "completed") return "cold";
  if (input.delta === undefined) return "cold";
  const deadline = input.usage?.promptCacheDeadline;
  if (deadline === undefined)
    return input.usage?.firstCacheRequest?.route === CODEX_SUBSCRIPTION_ROUTE ? "warm" : "cold";
  const expiresAt = Date.parse(deadline.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > input.nowMs ? "warm" : "cold";
}

export const advisorHelperInstruction = (
  helper: AdvisorTargetRef & { readonly options?: unknown },
) =>
  [
    "For legwork such as summarizing a long log, writing test code or checking a guess, call `delegate_task` with this exact target instead of guessing or retrying failed tool calls:",
    JSON.stringify({
      providerInstanceId: helper.providerInstanceId,
      model: helper.model,
      ...(helper.options === undefined ? {} : { options: helper.options }),
    }),
  ].join("\n");

/** One message to the advisor; the markers at its end name the advisor and what it has seen. */
export function composeAdvisorMessage(input: {
  readonly mode: "warm" | "cold";
  readonly leadThreadId: string;
  readonly prompt: string;
  readonly helperInstruction: string | undefined;
  readonly transcript: string;
  readonly question: string;
  readonly identity: string;
  readonly cursor: AdvisorCursor;
}): string {
  const sections =
    input.mode === "cold"
      ? [
          input.prompt,
          ...(input.helperInstruction === undefined ? [] : [input.helperInstruction]),
          `## The lead's thread\nThread \`${input.leadThreadId}\`. Read older history with \`t3_thread_read\`.\n\n${input.transcript || "Nothing yet."}`,
        ]
      : [
          `## New in the lead's thread since your last advice\n${input.transcript || "Nothing new."}`,
        ];
  return [
    ...sections,
    `## The lead's question\n${input.question}`,
    `${input.identity}\n${advisorCursorMarker(input.cursor)}`,
  ].join(SEPARATOR);
}

/** The transcript's share of one message once the other parts are in. */
export function transcriptByteBudget(input: {
  readonly transcriptTokens: number;
  readonly fixedParts: ReadonlyArray<string>;
}): number {
  const fixed = input.fixedParts.reduce((total, part) => total + byteLength(part), 0) + 512;
  return Math.max(0, Math.min(input.transcriptTokens * 4, ADVISOR_MESSAGE_MAX_BYTES - fixed));
}
