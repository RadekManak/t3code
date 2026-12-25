import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";

export function threadPromptCacheDeadline(
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  providerThread: Pick<OrchestrationV2ProviderThread, "id"> | null | undefined,
) {
  if (providerThread == null) return undefined;
  const latest = turns.reduce<OrchestrationV2ProviderTurn | undefined>(
    (current, turn) =>
      turn.providerThreadId === providerThread.id &&
      (current === undefined || turn.ordinal > current.ordinal)
        ? turn
        : current,
    undefined,
  );
  if (latest?.status !== "completed") return undefined;
  const usage = latest.tokenUsage;
  if (usage?.promptCacheDeadline !== undefined) return usage.promptCacheDeadline;
  // Retain reported deadlines from turns recorded before the fork field existed.
  if (usage?.promptCacheExpiresAt !== undefined && usage.promptCacheTtlMs !== undefined) {
    return {
      expiresAt: usage.promptCacheExpiresAt,
      lifetimeMs: usage.promptCacheTtlMs,
      source: "reported" as const,
    };
  }
  return undefined;
}
