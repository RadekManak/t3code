import {
  OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CODEX_SUBSCRIPTION_ROUTE } from "@t3tools/shared/fork/compactionMessage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import {
  CACHE_HISTORY_MS,
  estimateCacheLifetime,
  reportedCacheDeadline,
  type CacheTurn,
} from "./cacheLifetime.ts";

const decodeRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2ProviderTurnTokenUsage.fields.firstCacheRequest.schema),
);

export const withCacheDeadline = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  instanceId: ProviderInstanceId,
  turn: OrchestrationV2ProviderTurn,
) {
  const usage = turn.tokenUsage;
  if (turn.status !== "completed" || usage === undefined) return turn;
  const reported = reportedCacheDeadline(usage);
  if (reported !== undefined) {
    return { ...turn, tokenUsage: { ...usage, promptCacheDeadline: reported } };
  }
  const first = usage.firstCacheRequest;
  if (first?.route === CODEX_SUBSCRIPTION_ROUTE) return turn;
  const endedAt = Date.parse(usage.lastCacheRequestEndedAt ?? "");
  if (first === undefined || !Number.isFinite(endedAt)) return turn;
  const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
  const cutoff = DateTime.formatIso(DateTime.makeUnsafe(nowMs - CACHE_HISTORY_MS));
  const rows = yield* sql<{
    readonly provider_thread_id: string;
    readonly ordinal: number;
    readonly first_request: string | null;
    readonly previous_end: string | null;
    readonly last_end: string | null;
  }>`
    SELECT current.provider_thread_id, current.ordinal,
      json_extract(current.payload_json, '$.tokenUsage.firstCacheRequest') AS first_request,
      json_extract(previous.payload_json, '$.tokenUsage.lastCacheRequestEndedAt') AS previous_end,
      json_extract(current.payload_json, '$.tokenUsage.lastCacheRequestEndedAt') AS last_end
    FROM orchestration_v2_projection_provider_threads AS provider
    JOIN orchestration_v2_projection_provider_turns AS current
      ON current.thread_id = provider.thread_id AND current.provider_thread_id = provider.provider_thread_id
    LEFT JOIN orchestration_v2_projection_provider_turns AS previous
      ON previous.thread_id = current.thread_id AND previous.provider_thread_id = current.provider_thread_id
      AND previous.ordinal = current.ordinal - 1
    WHERE provider.provider_instance_id = ${instanceId}
      AND current.completed_at >= ${cutoff}
      AND json_extract(current.payload_json, '$.tokenUsage.firstCacheRequest.route') = ${first.route}
    UNION ALL
    SELECT current.provider_thread_id, current.ordinal, NULL, NULL,
      json_extract(current.payload_json, '$.tokenUsage.lastCacheRequestEndedAt')
    FROM orchestration_v2_projection_provider_turns AS current
    WHERE current.thread_id = (
      SELECT thread_id FROM orchestration_v2_projection_provider_threads
      WHERE provider_thread_id = ${turn.providerThreadId}
    ) AND current.provider_thread_id = ${turn.providerThreadId} AND current.ordinal = ${turn.ordinal - 1}
  `.pipe(Effect.option);
  if (rows._tag === "None") return turn;
  const byThread = new Map<string, Map<number, CacheTurn>>();
  for (const row of rows.value) {
    const id = ProviderThreadId.make(row.provider_thread_id);
    const turns = byThread.get(id) ?? new Map<number, CacheTurn>();
    byThread.set(id, turns);
    if (row.previous_end !== null && !turns.has(row.ordinal - 1)) {
      turns.set(row.ordinal - 1, {
        providerThreadId: id,
        ordinal: row.ordinal - 1,
        tokenUsage: { lastCacheRequestEndedAt: row.previous_end },
      });
    }
    const request =
      row.first_request === null
        ? undefined
        : Option.getOrUndefined(decodeRequest(row.first_request));
    if (row.first_request === null && turns.has(row.ordinal)) continue;
    turns.set(row.ordinal, {
      providerThreadId: id,
      ordinal: row.ordinal,
      tokenUsage: {
        ...(request === undefined ? {} : { firstCacheRequest: request }),
        ...(row.last_end === null ? {} : { lastCacheRequestEndedAt: row.last_end }),
      },
    });
  }
  const turns = byThread.get(turn.providerThreadId) ?? new Map<number, CacheTurn>();
  byThread.set(turn.providerThreadId, turns);
  turns.set(turn.ordinal, turn);
  const learned = estimateCacheLifetime(
    Array.from(byThread.values()).flatMap((thread) => [...thread.values()]),
    first.route,
    first.model,
    nowMs,
  );
  return learned === undefined
    ? turn
    : {
        ...turn,
        tokenUsage: {
          ...usage,
          promptCacheDeadline: {
            ...learned,
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(endedAt + learned.lifetimeMs)),
            source: "learned" as const,
          },
        },
      };
});
