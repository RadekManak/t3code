import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  resolveIdleCompaction,
  ServerSettings as ServerSettingsSchema,
} from "@t3tools/contracts/settings";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as IdleCompactionService from "../../orchestration-v2/IdleCompactionService.ts";
import {
  idleCompactionWindow,
  type IdleCompactionRecords,
} from "../../orchestration-v2/IdleCompaction.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { readDatabase } from "../../provider/Drivers/antigravityUsageReader.ts";
import { codexCacheRoute } from "@t3tools/shared/fork/compactionMessage";
import { cacheFamily, estimateCacheLifetime, type CacheTurn } from "./cacheLifetime.ts";
import { compactionDispatch } from "./compactionDecision.ts";
import { antigravityCompactThreshold } from "./providerCompactionPolicy.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function records(): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: 250_000,
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

describe("learned cache expiry", () => {
  it.each([
    { driver: "antigravity", lifetimeMinutes: 60 },
    { driver: "codex", lifetimeMinutes: 30 },
    { driver: "opencode", lifetimeMinutes: 20 },
  ] as const)("uses a learned deadline for $driver", ({ driver, lifetimeMinutes }) => {
    const data = records();
    data.providerThreads = [
      {
        ...data.providerThreads[0]!,
        driver: ProviderDriverKind.make(driver),
        ...(driver === "antigravity"
          ? {
              contextUsage: { usedTokens: 250_000, maxTokens: 1_048_576 },
              nativeMetadata: {
                antigravityCompaction: { runId, advertised: true, reportedUsage: true },
              },
            }
          : {}),
      },
    ];
    expect(idleCompactionWindow(data, NOW_MS)).toBeNull();
    const lifetimeMs = lifetimeMinutes * MINUTE_MS;
    const endMs = NOW_MS + lifetimeMs;
    const [turn] = data.providerTurns;
    data.providerTurns = [
      {
        ...turn!,
        tokenUsage: {
          ...turn!.tokenUsage!,
          promptCacheDeadline: {
            expiresAt: DateTime.formatIso(DateTime.makeUnsafe(endMs)),
            lifetimeMs,
            source: "learned",
            sampleCount: 12,
          },
        },
      },
    ];
    if (driver === "codex") {
      const usage = data.providerTurns[0]!.tokenUsage!;
      const withRoute = (route: string) => {
        const firstCacheRequest = cacheTurns([[25, true]], route)[1]!.tokenUsage!
          .firstCacheRequest!;
        data.providerTurns = [{ ...turn!, tokenUsage: { ...usage, firstCacheRequest } }];
      };
      withRoute("codex");
      expect(idleCompactionWindow(data, NOW_MS)).toBeNull();
      withRoute(codexCacheRoute("chatgpt")!);
      expect(idleCompactionWindow(data, NOW_MS)).toBeNull();
      withRoute(codexCacheRoute("apikey")!);
    }
    expect(idleCompactionWindow(data, NOW_MS)).toEqual({
      runId,
      startMs: endMs - 2 * MINUTE_MS,
      endMs,
    });
    expect(idleCompactionWindow(data, endMs)).toBeNull();
    if (driver === "antigravity") {
      data.messages = [{ ...data.messages[0]!, text: "/compact keep the decisions" }];
      expect(idleCompactionWindow(data, NOW_MS)).toBeNull();
    }
  });
});

const cacheTurns = (
  returns: ReadonlyArray<readonly [gapMinutes: number, warm: boolean]>,
  route = "openai",
  model = "gpt-6.1-sol",
): CacheTurn[] =>
  returns.flatMap(([minutes, warm], index) => {
    const id = ProviderThreadId.make(`cache-${route}-${model}-${index}`);
    const startedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW_MS - index * MINUTE_MS));
    return [
      {
        providerThreadId: id,
        ordinal: 1,
        tokenUsage: {
          lastCacheRequestEndedAt: DateTime.formatIso(
            DateTime.makeUnsafe(NOW_MS - (minutes + index) * MINUTE_MS),
          ),
        },
      },
      {
        providerThreadId: id,
        ordinal: 2,
        tokenUsage: {
          firstCacheRequest: {
            startedAt,
            inputTokens: 250_000,
            cacheReadTokens: warm ? 225_000 : 25_000,
            model,
            route,
          },
        },
      },
    ];
  });

describe("cache lifetime estimation", () => {
  const returns = [
    [3, true],
    [3, true],
    [3, true],
    [3, true],
    [23, true],
    [24, true],
    [29, true],
    [26, false],
    [37, false],
    [40, false],
  ] as const;

  it("keeps a mostly warm bucket and drops it during a majority-cold burst", () => {
    expect(estimateCacheLifetime(cacheTurns(returns), "openai", "gpt-6.2-sol", NOW_MS)).toEqual({
      lifetimeMs: 30 * MINUTE_MS,
      sampleCount: 10,
    });
    expect(
      estimateCacheLifetime(
        cacheTurns([...returns, [21, false], [22, false], [25, false]]),
        "openai",
        "gpt-6.2-sol",
        NOW_MS,
      ),
    ).toEqual({ lifetimeMs: 5 * MINUTE_MS, sampleCount: 13 });
  });

  it("requires ten recent consecutive returns on the same route and model family", () => {
    const mixed = [
      ...cacheTurns(returns.slice(1)),
      ...cacheTurns(returns, "openrouter"),
      ...cacheTurns(returns, "openai", "grok-4"),
    ];
    expect(estimateCacheLifetime(mixed, "openai", "o4-mini", NOW_MS)).toBeUndefined();
    expect(
      estimateCacheLifetime(
        cacheTurns(returns),
        "openai",
        "codex-mini",
        NOW_MS + 31 * 24 * 60 * MINUTE_MS,
      ),
    ).toBeUndefined();
    expect(cacheFamily("vendor/claude-opus-5")).toBe(cacheFamily("claude-sonnet-5"));
    expect(cacheFamily("other-1")).not.toBe(cacheFamily("other-2"));
  });
});

it.effect("uses a reported deadline before attempting to learn one", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const turn = records().providerTurns[0]!;
    const projected = yield* projections.withCacheDeadline(instanceId, {
      ...turn,
      tokenUsage: {
        ...turn.tokenUsage!,
        promptCacheTtlMs: 5 * MINUTE_MS,
        promptCacheExpiresAt: DateTime.formatIso(at(5 * MINUTE_MS)),
        firstCacheRequest: {
          startedAt: DateTime.formatIso(at(-MINUTE_MS)),
          inputTokens: 250_000,
          cacheReadTokens: 0,
          model: "claude-opus-5",
          route: instanceId,
        },
        lastCacheRequestEndedAt: DateTime.formatIso(at()),
      },
    });
    expect(projected.tokenUsage?.promptCacheDeadline).toEqual({
      expiresAt: DateTime.formatIso(at(5 * MINUTE_MS)),
      lifetimeMs: 5 * MINUTE_MS,
      source: "reported",
    });
  }).pipe(Effect.provide(testLayer)),
);

describe("Antigravity threshold compaction", () => {
  it.each([
    ["267000", 267_000],
    ["800K", 800_000],
    ["0.5M", 500_000],
    ["80%", 838_860],
    ["800K tokens", undefined],
    ["0", undefined],
  ] as const)("parses server override %s", (override, expected) => {
    expect(antigravityCompactThreshold(undefined, 1_048_576, override)).toBe(expected);
    expect(antigravityCompactThreshold("300000", 1_048_576, override)).toBe(300_000);
  });
});

const antigravity = ProviderDriverKind.make("antigravity");
const antigravityInstance = ProviderInstanceId.make("antigravity");
const database = SqlitePersistence.layerMemory;
const testLayer = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(database)),
  ServerSettings.ServerSettingsService.layerTest({
    idleCompaction: "off",
    providerInstances: {
      [antigravityInstance]: {
        driver: antigravity,
        enabled: true,
        config: { autoCompactWindow: "100000" },
      },
    },
  }),
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- compaction only asks whether a scheduled task settled; the real service needs the whole scheduler
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({
    findSettled: () => Effect.succeed(null),
  }),
  ProviderReplayHarness.layerWithRegistry(
    { name: "compaction" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId: antigravityInstance,
        driver: antigravity,
        getCapabilities: () => Effect.succeed(AcpProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("Compaction dispatch does not start the effect worker"),
      } satisfies ProviderAdapter.ProviderAdapter["Service"],
    ]),
    { databaseLayer: database, runEffectWorker: false },
  ),
);

const seedCompletedRun = Effect.gen(function* () {
  yield* TestClock.setTime(NOW_MS);
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const data = records();
  const selection = { instanceId: antigravityInstance, model: "gemini-test" };
  const envelope = { threadId, occurredAt: at() };
  yield* projections.apply({
    ...envelope,
    id: EventId.make("thread"),
    type: "thread.created",
    payload: { ...data.thread, providerInstanceId: antigravityInstance, modelSelection: selection },
  });
  yield* projections.apply({
    ...envelope,
    id: EventId.make("provider-thread"),
    type: "provider-thread.updated",
    payload: {
      ...data.providerThreads[0]!,
      driver: antigravity,
      providerInstanceId: antigravityInstance,
      contextUsage: { usedTokens: 131_095, maxTokens: 1_048_576, autoCompactThreshold: 40_000 },
      nativeMetadata: {
        antigravityCompaction: { runId, advertised: true, reportedUsage: true },
      },
    },
  });
  const run = {
    ...data.runs[0]!,
    providerInstanceId: antigravityInstance,
    modelSelection: selection,
  };
  yield* projections.apply({
    ...envelope,
    id: EventId.make("run"),
    type: "run.created",
    payload: run,
  });
  yield* projections.apply({
    ...envelope,
    id: EventId.make("message"),
    type: "message.updated",
    payload: data.messages[0]!,
  });
  return { envelope, run };
});

it.effect("retries threshold compaction after the same run's checkpoint capture", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const { envelope, run } = yield* seedCompletedRun;
    yield* outbox.enqueue([
      {
        id: `effect:checkpoint.capture:${runId}`,
        commandId: CommandId.make("checkpoint"),
        threadId,
        request: { type: "checkpoint.capture", runId, scopeId: CheckpointScopeId.make("root") },
      },
    ]);
    const command = compactionDispatch(threadId, runId, { type: "threshold", tokens: 131_095 });
    yield* orchestrator.dispatch(command);
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(({ id }) => id),
    ).not.toContain(command.messageId);
    yield* projections.apply({
      ...envelope,
      id: EventId.make("capture-completed"),
      type: "run.updated",
      payload: { ...run, checkpointId: CheckpointId.make("post-turn") },
    });
    yield* orchestrator.dispatch(command);
    yield* orchestrator.dispatch(command);
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages
        .filter(({ text }) => text === "/compact")
        .map(({ id }) => id),
    ).toEqual([command.messageId]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("idle compaction does not dispatch ahead of a queued run", () =>
  Effect.gen(function* () {
    const { envelope, run } = yield* seedCompletedRun;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const queued = {
      ...run,
      id: RunId.make("run-queued"),
      userMessageId: MessageId.make("message-queued"),
      ordinal: 2,
      status: "queued" as const,
      startedAt: null,
      completedAt: null,
      queueHeld: true,
    };
    yield* projections.apply({
      ...envelope,
      id: EventId.make("queued"),
      type: "run.created",
      payload: queued,
    });
    const checked = yield* Queue.unbounded<void>();
    const compactionAttempts: string[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "orchestrationV2.dispatch.withReceipt") {
            const command = span.attributes.get("orchestration_v2.command_id");
            if (typeof command === "string" && command.startsWith("server:threshold-compact:"))
              compactionAttempts.push(command);
          }
          if (span.name === "IdleCompactionService.compactWhenDue")
            Queue.offerUnsafe(checked, undefined);
        };
        return span;
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* IdleCompactionService.make.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...orchestrator,
          streamReactorEvents: () =>
            Stream.make({
              ...envelope,
              id: EventId.make("run-completed"),
              type: "run.updated",
              payload: run,
            }),
        }),
      );
      yield* service.start();
      yield* Queue.take(checked);
    }).pipe(Effect.withTracer(tracer));
    expect(compactionAttempts).toEqual([]);
  }).pipe(Effect.provide(testLayer)),
);

const decodeServerSettings = Schema.decodeUnknownSync(ServerSettingsSchema);

it("uses Antigravity and Codex idle overrides for their configured instances", () => {
  const settings = decodeServerSettings({
    idleCompaction: "off",
    providerInstances: {
      agy_work: { driver: "antigravity", config: { idleCompaction: "onReturn" } },
      codex_work: { driver: "codex", config: { idleCompaction: "beforeCacheExpires" } },
      codex_personal: { driver: "codex", config: { idleCompaction: "default" } },
      opencode_work: { driver: "opencode", config: { idleCompaction: "onReturn" } },
    },
  });
  expect(resolveIdleCompaction(settings, ProviderInstanceId.make("opencode_work"))).toBe(
    "onReturn",
  );
  expect(resolveIdleCompaction(settings, ProviderInstanceId.make("agy_work"))).toBe("onReturn");
  expect(resolveIdleCompaction(settings, ProviderInstanceId.make("codex_work"))).toBe(
    "beforeCacheExpires",
  );
  expect(resolveIdleCompaction(settings, ProviderInstanceId.make("codex_personal"))).toBe("off");
});

describe("Antigravity cache usage", () => {
  const varint = (value: number) => {
    const bytes: number[] = [];
    do {
      const low = value % 128;
      value = Math.floor(value / 128);
      bytes.push(low + (value > 0 ? 128 : 0));
    } while (value > 0);
    return bytes;
  };
  const num = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
  const msg = (field: number, bytes: readonly number[]) => [
    ...varint(field * 8 + 2),
    ...varint(bytes.length),
    ...bytes,
  ];
  const stamp = (seconds: number) => [...num(1, seconds), ...num(2, 0)];

  it.effect("names the model of steps read after a turn's start from the newest generation", () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const file = (yield* Path.Path).join(dir, "conversation.db");
      const db = new NodeSqlite.DatabaseSync(file);
      db.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)");
      db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
      const opus = [...num(3, 1534), ...msg(19, [...Buffer.from("Claude Opus 4.6")])];
      db.prepare("INSERT INTO gen_metadata VALUES (0, ?)").run(new Uint8Array(msg(1, opus)));
      for (const idx of [0, 3]) {
        db.prepare("INSERT INTO steps VALUES (?, ?)").run(
          idx,
          new Uint8Array([
            ...msg(1, stamp(1780000000 + idx)),
            ...msg(8, stamp(1780000001 + idx)),
            ...msg(9, num(2, 10)),
            ...msg(24, num(1, 1534)),
          ]),
        );
      }
      db.close();
      const data = yield* readDatabase(file, "conversation", 0, 2);
      expect(
        data?.candidates.map(({ modelId, requestWindow }) => ({
          model: data.models.get(modelId),
          requestWindow,
        })),
      ).toEqual([
        {
          model: "claude-opus-4-6",
          requestWindow: { startedAtMs: 1780000003000, endedAtMs: 1780000004000 },
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
