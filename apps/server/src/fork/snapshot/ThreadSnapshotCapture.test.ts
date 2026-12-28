import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ThreadSnapshotDocument } from "@t3tools/contracts/threadSnapshot";
import { type OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ThreadSnapshotCapture from "./ThreadSnapshotCapture.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for snapshots"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-snapshot-capture-" });
const layerOrchestration = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "thread-snapshot-capture" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);
const layerTest = ThreadSnapshotCapture.layer.pipe(
  Layer.provideMerge(ProjectStore.layer.pipe(Layer.provide(layerDatabase))),
  Layer.provideMerge(layerOrchestration),
  Layer.provideMerge(layerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const threadId = ThreadId.make("thread:snapshot-capture");
const PNG = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13);
const decodeDocument = Schema.decodeUnknownSync(Schema.toCodecJson(ThreadSnapshotDocument));

it.effect("captures the whole thread, however far back, as a document the viewer decodes", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const checkout = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-snapshot-work-" });
    yield* fileSystem.makeDirectory(`${checkout}/src`);
    yield* fileSystem.writeFileString(`${checkout}/src/auth.ts`, "export const token = 2;\n");
    yield* fileSystem.writeFileString(`${checkout}/src/other.ts`, "export const other = 1;\n");
    const shot = `${checkout}/old.png`;
    yield* fileSystem.writeFile(shot, PNG);

    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:snapshot-capture"),
      threadId,
      projectId: ProjectId.make("project:snapshot-capture"),
      title: "Capture me",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: checkout,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("owner-message-for-capture"),
      threadId,
      messageId: MessageId.make("message:capture"),
      text: "Build it",
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });
    const { runs } = (yield* orchestrator.getThreadSnapshotWindow(threadId, { rowLimit: 10 }))
      .projection;
    const runId = runs[0]!.id;
    const eventSink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const turnItem = (id: string, ordinal: number, payload: object) => ({
      id: EventId.make(`event:${id}`),
      type: "turn-item.updated" as const,
      threadId,
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(id),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        title: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        messageId: MessageId.make(id),
        ...payload,
      } as OrchestrationV2TurnItem,
    });
    yield* eventSink.write({
      events: [
        turnItem("item:old-edit", 1, {
          type: "file_change",
          fileName: "src/auth.ts",
          diffStr: "-const token = 1;\n+const token = 2;\n",
        }),
        turnItem("item:old-command", 2, {
          type: "command_execution",
          input: "ls src",
          output: "auth.ts\nother.ts\n",
        }),
        turnItem("item:old-image", 3, {
          type: "assistant_message",
          text: `![Old](${shot})`,
          streaming: false,
        }),
        ...Array.from({ length: 30 }, (_, index) =>
          turnItem(`item:ask-${index}`, index + 4, {
            type: "user_message",
            text: `Ask ${index}`,
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            attachments: [],
          }),
        ),
      ],
    });

    const capture = yield* ThreadSnapshotCapture.ThreadSnapshotCapture;
    const opened = yield* capture.open(threadId);
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const options = { attachmentsDir, providers: [], includeToolOutput: false, includeFiles: [] };
    const captured = yield* capture.capture(opened, {
      ...options,
      includeToolOutput: true,
      includeFiles: [`${checkout}/src/auth.ts`],
    });
    const document = decodeDocument(captured.document);

    // The opening window is the recent end; the rest came from walking the cursor chain.
    assert.isAbove(document.history.length, 0);
    const rowIds = new Set<string>([
      ...document.stream.flatMap((event) =>
        event.type === "thread" && event.item.kind === "snapshot"
          ? event.item.projection.visibleTurnItems.map((row) => row.sourceItemId)
          : [],
      ),
      ...document.history.flatMap(({ page }) => page.items.map((row) => row.sourceItemId)),
    ]);
    for (const id of [
      "item:old-edit",
      "item:old-command",
      "item:old-image",
      "item:ask-0",
      "item:ask-29",
    ]) {
      assert.isTrue(rowIds.has(id), `missing ${id}`);
    }
    assert.isDefined(document.items["item:old-edit"]);
    assert.deepEqual(
      document.commandOutputs["item:old-command"]?.map((frame) => frame.text),
      ["auth.ts\nother.ts\n"],
    );
    assert.isDefined(document.media[shot]);

    // Files are read from disk, only those the thread's changes name.
    assert.deepEqual(
      captured.candidateFiles.map((file) => file.path),
      [`${checkout}/src/auth.ts`],
    );
    assert.strictEqual(
      document.files[`${checkout}/src/auth.ts`]?.text,
      "export const token = 2;\n",
    );
    assert.deepEqual(opened.workspaceRoots, [checkout]);

    const notReferenced = yield* capture
      .capture(opened, { ...options, includeFiles: [`${checkout}/src/other.ts`] })
      .pipe(Effect.flip);
    assert.strictEqual(notReferenced.reason, "invalid_selection");

    // Rows read their own detail when the items could not be read together.
    const withoutOutput = yield* capture.capture({ ...opened, items: [] }, options);
    const withoutOutputDocument = decodeDocument(withoutOutput.document);
    assert.deepEqual(withoutOutputDocument.files, {});
    assert.deepEqual(withoutOutputDocument.items, document.items);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
