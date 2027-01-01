import type { CodexSettings } from "@t3tools/contracts/settings";
import { DEFAULT_CODEX_FLEX_RETRY_MINUTES } from "@t3tools/contracts/codexFlexRetry";

/** The value Codex reads as an explicit request for standard routing. */
export const CODEX_STANDARD_SERVICE_TIER = "default";

export const CODEX_FLEX_FALLBACK_MESSAGE =
  "Flex capacity unavailable. Switched to the Standard tier.";

const FIRST_DELAY_MS = 2_000;
const MAX_DELAY_MS = 60_000;

export type CodexFlexRetryStep =
  | { readonly kind: "retry"; readonly delayMs: number }
  | { readonly kind: "standard" }
  | { readonly kind: "fail" };

export function codexFlexRetryWindowMs(settings: Pick<CodexSettings, "flexRetryMinutes">): number {
  const minutes = settings.flexRetryMinutes
    ? Number.parseInt(settings.flexRetryMinutes, 10)
    : DEFAULT_CODEX_FLEX_RETRY_MINUTES;
  return minutes * 60_000;
}

/** Codex never retries `flexUnavailable`, so the turn retries here until the window closes. */
export function nextCodexFlexRetryStep(
  settings: Pick<CodexSettings, "flexRetryMinutes" | "flexExhausted">,
  attempt: number,
  elapsedMs: number,
  ranOnStandard: boolean,
): CodexFlexRetryStep {
  const delayMs = Math.min(FIRST_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS);
  if (elapsedMs + delayMs <= codexFlexRetryWindowMs(settings)) return { kind: "retry", delayMs };
  return settings.flexExhausted === "standard" && !ranOnStandard
    ? { kind: "standard" }
    : { kind: "fail" };
}
