import { CommandId, MessageId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { AntigravitySettings, type ServerSettings } from "@t3tools/contracts/settings";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@t3tools/shared/claudeCompaction";
import {
  compactionCacheDeadline,
  ESTIMATED_IDLE_COMPACTION_PREFIX,
  THRESHOLD_COMPACTION_PREFIX,
} from "@t3tools/shared/fork/compactionMessage";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { compactionCandidate } from "../../orchestration-v2/IdleCompaction.ts";
import { antigravityCompactThreshold } from "./providerCompactionPolicy.ts";

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
type Candidate = NonNullable<ReturnType<typeof compactionCandidate>>;

// Allow enough time to resume the session and send the command while the cache is warm.
const LEAD_MS = 2 * 60_000;
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);

export function idleWindowForProvider(
  { latestRun, providerThread, providerTurns }: Candidate,
  nowMs: number,
) {
  if (
    providerThread.driver === "antigravity" &&
    providerThread.nativeMetadata?.antigravityCompaction?.advertised !== true
  )
    return null;
  const usage = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id)
    .reduce<(typeof providerTurns)[number] | undefined>(
      (latest, turn) => (latest === undefined || turn.ordinal > latest.ordinal ? turn : latest),
      undefined,
    )?.tokenUsage;
  const reportedExpiry =
    providerThread.driver === "claudeAgent" ? usage?.promptCacheExpiresAt : undefined;
  const deadline = compactionCacheDeadline(providerThread.driver, usage);
  const endMs = Date.parse(deadline?.expiresAt ?? reportedExpiry ?? "");
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  if (deadline?.source === "learned" && providerThread.appThreadId !== latestRun.threadId)
    return null;
  if (
    (usage?.usedTokens ?? providerThread.contextUsage?.usedTokens ?? 0) <
    COMPACTION_SUGGESTION_MIN_TOKENS
  )
    return null;
  return { runId: latestRun.id, startMs: endMs - LEAD_MS, endMs };
}

export function thresholdCompactionTokens(
  { latestRun, providerThread }: Candidate,
  settings: Pick<ServerSettings, "providerInstances">,
): number | undefined {
  if (providerThread.driver !== "antigravity") return undefined;
  const state = providerThread.nativeMetadata?.antigravityCompaction;
  const usage = providerThread.contextUsage;
  if (state?.runId !== latestRun.id || !state.advertised || !state.reportedUsage || usage == null)
    return undefined;
  const instance = Object.hasOwn(settings.providerInstances, providerThread.providerInstanceId)
    ? settings.providerInstances[providerThread.providerInstanceId]
    : undefined;
  const config = Option.getOrUndefined(decodeAntigravitySettings(instance?.config ?? {}));
  const threshold = antigravityCompactThreshold(config?.autoCompactWindow, usage.maxTokens);
  return threshold !== undefined &&
    usage.usedTokens >= threshold &&
    (state.minimumSinceCompaction === undefined ||
      (state.minimumSinceCompaction !== null && state.minimumSinceCompaction < threshold))
    ? usage.usedTokens
    : undefined;
}

export function compactionDispatch(
  threadId: ThreadId,
  runId: RunId,
  trigger:
    | { readonly type: "idle"; readonly estimated: boolean }
    | {
        readonly type: "threshold";
        readonly tokens: number;
      },
): Dispatch {
  const operation = trigger.type === "threshold" ? "threshold-compact" : "idle-compact";
  const prefix =
    trigger.type === "threshold"
      ? `${THRESHOLD_COMPACTION_PREFIX}${trigger.tokens}:`
      : trigger.estimated
        ? ESTIMATED_IDLE_COMPACTION_PREFIX
        : "idle-compact:";
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`server:${operation}:${threadId}:${runId}`),
    messageId: MessageId.make(`${prefix}${threadId}:${runId}`),
    threadId,
    text: IDLE_COMPACTION_TEXT,
    attachments: [],
    createdBy: "agent",
    creationSource: "server",
    idleCompaction: "beforeCacheExpires",
    dispatchMode: { type: "start_immediately" },
  };
}

export function isForkCompactionDispatch(command: OrchestrationV2ServerCommand) {
  return (
    command.type === "message.dispatch" &&
    command.idleCompaction === "beforeCacheExpires" &&
    command.creationSource === "server" &&
    (command.messageId.startsWith(THRESHOLD_COMPACTION_PREFIX) ||
      command.messageId.startsWith(ESTIMATED_IDLE_COMPACTION_PREFIX))
  );
}

export function isCompactionSource(command: Dispatch, candidate: Candidate | null, nowMs: number) {
  if (
    candidate === null ||
    (candidate.providerThread.driver === "antigravity" &&
      candidate.providerThread.nativeMetadata?.antigravityCompaction?.advertised !== true)
  )
    return false;
  const operation = command.messageId.startsWith(THRESHOLD_COMPACTION_PREFIX)
    ? "threshold-compact"
    : "idle-compact";
  // The cache window can close between the service's check and this dispatch.
  if (operation === "idle-compact" && idleWindowForProvider(candidate, nowMs) === null)
    return false;
  return command.commandId === `server:${operation}:${command.threadId}:${candidate.latestRun.id}`;
}
