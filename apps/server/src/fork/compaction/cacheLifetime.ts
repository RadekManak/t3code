import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts/orchestrationV2";

type CacheUsage = Pick<
  OrchestrationV2ProviderTurnTokenUsage,
  "firstCacheRequest" | "lastCacheRequestEndedAt"
>;
export type CacheTurn = Pick<OrchestrationV2ProviderTurn, "providerThreadId" | "ordinal"> & {
  readonly tokenUsage?: CacheUsage | undefined;
};

const minute = 60_000;
export const CACHE_HISTORY_MS = 30 * 24 * 60 * minute;
const bucketEdges = [5, 10, 15, 20, 30, 45, 60, 90, 120].map((edge) => edge * minute);

export function cacheFamily(model: string) {
  const name = model.toLowerCase().split("/").at(-1) ?? "";
  if (name.includes("claude")) return "claude";
  if (/(?:gpt|codex|^o\d)/.test(name)) return "gpt";
  if (name.includes("gemini")) return "gemini";
  if (name.includes("grok")) return "grok";
  if (name.includes("deepseek")) return "deepseek";
  return `exact:${model}`;
}

// Each invocation sees only turns from a single provider instance.
export function estimateCacheLifetime(
  turns: ReadonlyArray<CacheTurn>,
  route: string,
  model: string,
  nowMs: number,
) {
  const family = cacheFamily(model);
  const buckets = Array.from({ length: bucketEdges.length + 1 }, () => ({ warm: 0, cold: 0 }));
  const previous = new Map<CacheTurn["providerThreadId"], CacheTurn>();
  let sampleCount = 0;
  for (const turn of turns.toSorted((left, right) => left.ordinal - right.ordinal)) {
    const prior = previous.get(turn.providerThreadId);
    previous.set(turn.providerThreadId, turn);
    const request = turn.tokenUsage?.firstCacheRequest;
    if (
      prior?.ordinal !== turn.ordinal - 1 ||
      request === undefined ||
      request.route !== route ||
      cacheFamily(request.model) !== family ||
      request.inputTokens <= 0
    )
      continue;
    const start = Date.parse(request.startedAt);
    const gap = start - Date.parse(prior.tokenUsage?.lastCacheRequestEndedAt ?? "");
    if (start < nowMs - CACHE_HISTORY_MS || start > nowMs || !Number.isFinite(gap) || gap < 0)
      continue;
    const index = bucketEdges.findIndex((edge) => gap <= edge);
    const bucket = buckets[index === -1 ? bucketEdges.length : index]!;
    if (request.cacheReadTokens / request.inputTokens >= 0.5) bucket.warm++;
    else bucket.cold++;
    sampleCount++;
  }
  if (sampleCount < 10) return undefined;
  let lifetimeMs: number | undefined;
  for (const [index, bucket] of buckets.entries()) {
    if (bucket.cold > bucket.warm) break;
    const edge = bucketEdges[index];
    if (bucket.warm >= 3 && edge !== undefined) lifetimeMs = edge;
  }
  return lifetimeMs === undefined ? undefined : { lifetimeMs, sampleCount };
}

export function reportedCacheDeadline(usage: OrchestrationV2ProviderTurnTokenUsage) {
  const lifetimeMs = usage.promptCacheTtlMs;
  const expiresAt = usage.promptCacheExpiresAt;
  return lifetimeMs !== undefined &&
    expiresAt !== undefined &&
    Number.isFinite(Date.parse(expiresAt))
    ? { expiresAt, lifetimeMs, source: "reported" as const }
    : undefined;
}
