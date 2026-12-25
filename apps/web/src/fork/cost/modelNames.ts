import { normalizeModelId } from "@t3tools/client-runtime/fork/turnModel";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import { getTriggerDisplayModelName } from "../../components/chat/providerIconUtils";

/** The composer's short name for a model id, looked up on its instance first, then anywhere. */
export function modelDisplayName(
  providers: ReadonlyArray<ServerProvider>,
  model: string,
  instanceId?: ProviderInstanceId,
): string {
  const normalized = normalizeModelId(model);
  const ordered =
    instanceId === undefined
      ? providers
      : [
          ...providers.filter((provider) => provider.instanceId === instanceId),
          ...providers.filter((provider) => provider.instanceId !== instanceId),
        ];
  for (const provider of ordered) {
    const match =
      provider.models.find((candidate) => candidate.slug === model) ??
      provider.models.find((candidate) => normalizeModelId(candidate.slug) === normalized);
    if (match !== undefined) return getTriggerDisplayModelName(match, provider.driver);
  }
  return normalized;
}
