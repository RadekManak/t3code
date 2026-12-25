import type { AntigravitySettings } from "@t3tools/contracts/settings";

export function antigravityCompactThreshold(
  configured: AntigravitySettings["autoCompactWindow"],
  maxTokens: number | null | undefined,
  override = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE,
): number | undefined {
  const configuredTokens = Number(configured);
  if (
    Number.isInteger(configuredTokens) &&
    configuredTokens >= 100_000 &&
    configuredTokens <= 1_000_000
  )
    return configuredTokens;
  const match = /^(\d+(?:\.\d+)?)([kKmM%]?)$/.exec(override?.trim() ?? "");
  if (match === null) return undefined;
  const [, value, suffix] = match;
  const count = Number(value);
  let tokens = count;
  switch (suffix?.toLowerCase()) {
    case "k":
      tokens = Math.round(count * 1_000);
      break;
    case "m":
      tokens = Math.round(count * 1_000_000);
      break;
    case "%":
      if (maxTokens == null || count > 100) return undefined;
      tokens = Math.floor((count * maxTokens) / 100);
      break;
    default:
      if (value?.includes(".")) return undefined;
  }
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
}
