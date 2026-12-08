export const THRESHOLD_COMPACTION_PREFIX = "auto-compact-threshold:";
export const ESTIMATED_IDLE_COMPACTION_PREFIX = "idle-compact-estimated:";

export function thresholdCompactionTokenCount(messageId: string): number | undefined {
  if (!messageId.startsWith(THRESHOLD_COMPACTION_PREFIX)) return undefined;
  const tokens = Number(messageId.slice(THRESHOLD_COMPACTION_PREFIX.length).split(":", 1)[0]);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}

export function isCompactCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<unknown>;
}) {
  return /^\/compact(?:\s|$)/.test(message.text.trim()) && message.attachments.length === 0;
}
