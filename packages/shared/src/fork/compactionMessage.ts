import type { OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts/orchestrationV2";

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

export const CODEX_SUBSCRIPTION_ROUTE = "codex:chatgpt";

export function codexCacheRoute(authMode: string | null | undefined) {
  if (authMode === "chatgpt" || authMode === "chatgptAuthTokens") return CODEX_SUBSCRIPTION_ROUTE;
  return authMode === "apikey" || authMode === "bedrockApiKey" || authMode === "bedrockAccessKeys"
    ? `codex:${authMode}`
    : undefined;
}

export function compactionCacheDeadline(
  driver: string,
  usage: OrchestrationV2ProviderTurnTokenUsage | undefined,
) {
  const deadline = usage?.promptCacheDeadline;
  // Older Codex estimates pooled subscription and API traffic under the instance ID.
  if (
    driver === "codex" &&
    deadline?.source === "learned" &&
    (usage?.firstCacheRequest?.route === CODEX_SUBSCRIPTION_ROUTE ||
      !usage?.firstCacheRequest?.route.startsWith("codex:"))
  )
    return undefined;
  return deadline;
}
