import type { ExecutionEnvironmentCapabilities, ProviderDriverKind } from "@t3tools/contracts";

export function showProviderCompactionField(
  driver: ProviderDriverKind | undefined,
  field: string,
  capabilities: Pick<ExecutionEnvironmentCapabilities, "providerCompaction"> | undefined,
) {
  if (
    (field === "idleCompaction" && driver !== "claudeAgent") ||
    (field === "autoCompactWindow" && driver === "antigravity")
  ) {
    return capabilities?.providerCompaction === true;
  }
  return true;
}
