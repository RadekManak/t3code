import type { AcpAdapterFlavor } from "@t3tools/provider-acp/server/adapter";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { readDatabase } from "../../provider/Drivers/antigravityUsageReader.ts";
import { antigravityManagedPath } from "../../provider/acp/AntigravityProfilePaths.ts";
import { antigravityPromptBaseline } from "../../provider/acp/AntigravityTurnOutcome.ts";
import { cacheFamily } from "./cacheLifetime.ts";

export const readAntigravityTurnCacheUsage = Effect.fnUntraced(function* (
  instanceId: ProviderInstanceId,
  input: Parameters<NonNullable<AcpAdapterFlavor["readTurnCacheUsage"]>>[0],
) {
  const baseline = antigravityPromptBaseline(input.turnStart);
  if (baseline === undefined || baseline.sessionId !== input.sessionId) return undefined;
  const file = yield* Effect.tryPromise({
    try: () =>
      antigravityManagedPath(
        baseline.root,
        ["antigravity-acp", "conversations", `${baseline.sessionId}.db`],
        "file",
      ),
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => undefined));
  if (
    file === undefined ||
    (baseline.identity !== undefined &&
      (file.info.dev !== baseline.identity.dev || file.info.ino !== baseline.identity.ino))
  )
    return undefined;
  const start = DateTime.toEpochMillis(input.startedAt);
  const end = DateTime.toEpochMillis(input.completedAt);
  const data = yield* readDatabase(file.path, baseline.sessionId, end, baseline.startIndex).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (data === null) return undefined;
  const requests = data.candidates.map(({ record, requestWindow, modelQuality, modelId }) => ({
    ...record.totals,
    model: modelQuality === 4 ? record.model : data.models.get(modelId),
    requestWindow,
  }));
  const first = requests[0];
  const last = requests.at(-1);
  const model = first?.model;
  if (
    first?.requestWindow === undefined ||
    !model ||
    last?.requestWindow === undefined ||
    requests.some(
      (request, index) =>
        !request.model ||
        cacheFamily(request.model) !== cacheFamily(model) ||
        request.requestWindow === undefined ||
        request.requestWindow.startedAtMs < start ||
        request.requestWindow.endedAtMs > end ||
        (index > 0 &&
          request.requestWindow.startedAtMs < (requests[index - 1]?.requestWindow?.endedAtMs ?? 0)),
    )
  )
    return undefined;
  const firstInput =
    first.uncachedInputTokens + first.cachedInputTokens + first.cacheCreationTokens;
  if (firstInput <= 0) return undefined;
  const inputTokens = last.uncachedInputTokens + last.cachedInputTokens + last.cacheCreationTokens;
  return {
    usedTokens: input.contextUsage?.usedTokens ?? inputTokens + last.outputTokens,
    maxTokens: input.contextUsage?.maxTokens ?? null,
    inputTokens,
    cachedInputTokens: last.cachedInputTokens,
    outputTokens: last.outputTokens,
    reasoningOutputTokens: last.reasoningTokens,
    updatedAt: DateTime.formatIso(input.completedAt),
    firstCacheRequest: {
      startedAt: DateTime.formatIso(DateTime.makeUnsafe(first.requestWindow.startedAtMs)),
      inputTokens: firstInput,
      cacheReadTokens: first.cachedInputTokens,
      model,
      route: instanceId,
    },
    lastCacheRequestEndedAt: DateTime.formatIso(DateTime.makeUnsafe(last.requestWindow.endedAtMs)),
  };
});
