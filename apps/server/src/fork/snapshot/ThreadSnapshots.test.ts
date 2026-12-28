import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { THREAD_SNAPSHOT_CSP } from "@t3tools/contracts/threadSnapshot";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../../config.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as Gitleaks from "./Gitleaks.ts";
import * as GitleaksBinary from "./GitleaksBinary.ts";
import * as SnapshotWorker from "./SnapshotWorker.ts";
import * as ThreadSnapshotCapture from "./ThreadSnapshotCapture.ts";
import * as ThreadSnapshotHttp from "./ThreadSnapshotHttp.ts";
import * as ThreadSnapshotStore from "./ThreadSnapshotStore.ts";
import { prepareDraft, publishDocument } from "./threadSnapshotJobs.ts";
import * as Snapshots from "./ThreadSnapshots.ts";

const threadId = ThreadId.make("thread:snapshot-test");
const HOME = "/home/tester";
const HOSTNAME = "canary-workstation";
const USERNAME = "canaryuser";
const WORKTREE = "/home/tester/work/app";
// Joined at run time so no secret scanner reads this file as holding a credential. The scanner
// rejects a low-entropy value, so the body is mixed.
const TOKEN = ["ghp", "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5"].join("_");
const EMAIL = "someone.private@example.org";
const PRIVATE_IP = "10.20.30.40";
// A title cut short mid-address, as the first message becomes the thread's title.
const CUT_EMAIL = `${EMAIL.slice(0, 10)}…`;
const FILE_PATH = `${WORKTREE}/src/secret.ts`;
const FILE_TEXT = "export const FILE_BODY_CANARY = 1;";
const DIFF_TEXT = "+DIFF_BODY_CANARY";
const OUTPUT_TEXT = "COMMAND_OUTPUT_CANARY";
const REASONING_TEXT = "REASONING_CANARY";
const PLAN_TEXT = "PLAN_CANARY";
const SKIPPED_TEXT = "SKIPPED_TURN_CANARY";
const SKIPPED_IMAGE = "data:image/png;base64,U0tJUFBFRF9JTUFHRV9DQU5BUlk=";

// A recording of the shape capture produces. The service never decodes it, so the fixture holds
// only what shaping and redaction read.
const recording = {
  format: "t3-thread-snapshot",
  version: 1,
  capturedAt: "2026-12-01T00:00:00.000Z",
  stream: [
    {
      type: "thread",
      item: {
        kind: "snapshot",
        items: [
          {
            type: "assistant_message",
            id: "item:message",
            runId: "run:1",
            title: `Mail ${CUT_EMAIL}`,
            text: `Opened ${WORKTREE}/README.md on ${HOSTNAME} (${PRIVATE_IP}) as ${HOME}/.ssh/config. Mail ${EMAIL}. Token ${TOKEN}. Signed in as ${USERNAME}. Root \`${WORKTREE}/\`.`,
          },
          { type: "reasoning", id: "item:reasoning", runId: "run:1", text: REASONING_TEXT },
          { type: "proposed_plan", id: "item:plan", runId: "run:1", markdown: PLAN_TEXT },
          {
            type: "file_change",
            id: "item:file",
            runId: "run:1",
            fileName: FILE_PATH,
            diffStr: DIFF_TEXT,
          },
          {
            type: "command_execution",
            id: "item:command",
            runId: "run:1",
            command: "ls",
            output: OUTPUT_TEXT,
          },
          {
            type: "user_message",
            id: "item:skipped",
            runId: "run:2",
            text: SKIPPED_TEXT,
            attachments: [{ id: "attachment:skipped" }],
          },
        ],
      },
    },
  ],
  history: [],
  items: {
    "item:file": {
      item: { type: "file_change", id: "item:file", fileName: FILE_PATH, diffStr: DIFF_TEXT },
    },
  },
  commandOutputs: { "item:command": [{ kind: "replace", text: OUTPUT_TEXT }] },
  renders: {},
  attachments: {
    "attachment:skipped": { name: "skipped.png", mimeType: "image/png", dataUri: SKIPPED_IMAGE },
  },
  media: {},
  files: {},
};

// Capture reads command output and files only when asked, as the real one does.
const layerCapture = Layer.succeed(
  ThreadSnapshotCapture.ThreadSnapshotCapture,
  ThreadSnapshotCapture.ThreadSnapshotCapture.of({
    open: () =>
      Effect.succeed({
        thread: { title: "Canary thread" } as ThreadSnapshotCapture.OpenedThread["thread"],
        workspaceRoots: [WORKTREE],
        items: [],
      }),
    capture: (_opened, input) =>
      Effect.succeed({
        document: {
          ...recording,
          commandOutputs: input.includeToolOutput ? recording.commandOutputs : {},
          files: Object.fromEntries(
            input.includeFiles
              .filter((file) => file === FILE_PATH)
              .map((file) => [file, { text: FILE_TEXT, truncated: false }]),
          ),
        },
        candidateFiles: [{ path: FILE_PATH, sizeBytes: FILE_TEXT.length }],
      }),
  }),
);

// Finds the token the way the real scanner reports it: the value and the rule that named it.
const layerScanner = Layer.succeed(
  Gitleaks.Gitleaks,
  Gitleaks.Gitleaks.of({
    scan: (strings) =>
      Effect.succeed(
        [...strings].some((text) => text.includes(TOKEN))
          ? { status: "scanned", secrets: [{ rule: "github-pat", value: TOKEN }] }
          : { status: "scanned", secrets: [] },
      ),
  }),
);

const layerViewer = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-snapshot-viewer-" });
    yield* fs.writeFileString(
      `${staticDir}/snapshot-viewer.html`,
      "<!doctype html><html><body><!--T3_SNAPSHOT_SLOT--></body></html>",
    );
    return ServerConfig.ServerConfig.of({ ...config, staticDir });
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-snapshot-test-" })));

// The jobs the child process runs, run here so a test can stand in for the capture and scanner.
const layerWorker = Layer.effect(
  SnapshotWorker.SnapshotWorker,
  Effect.map(
    Effect.context<ThreadSnapshotCapture.ThreadSnapshotCapture | Gitleaks.Gitleaks>(),
    (services) =>
      SnapshotWorker.SnapshotWorker.of({
        prepare: (request) =>
          prepareDraft(request).pipe(
            Effect.map((prepared) => ({ ...prepared, draft: Buffer.from(prepared.draft) })),
            Effect.provideContext(services),
          ),
        publish: (request, draft) => publishDocument(request, new TextDecoder().decode(draft)),
      }),
  ),
).pipe(Layer.provide([layerCapture, layerScanner]));

const layerSnapshots = Snapshots.layer.pipe(
  Layer.provideMerge(ThreadSnapshotStore.layer),
  Layer.provide([
    layerWorker,
    ProviderRegistry.layerEmpty,
    Layer.succeed(GitleaksBinary.GitleaksBinary, { find: Effect.succeed(null) }),
  ]),
  Layer.provideMerge(layerViewer),
  Layer.provide([
    Layer.succeed(HostProcess.HomeDirectory, HOME),
    Layer.succeed(HostProcess.Hostname, HOSTNAME),
    Layer.succeed(HostProcess.Username, USERNAME),
  ]),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const publishedText = (code: string) =>
  Effect.gen(function* () {
    const snapshots = yield* Snapshots.ThreadSnapshots;
    const page = yield* snapshots.page(code);
    assert.isNotNull(page);
    return new TextDecoder().decode(page!);
  });

const capturedOnly = { threadId, includeToolOutput: false, includeFiles: [] };
const shapedOff = { includeReasoning: false, includePlans: false, excludeRunIds: [] };

it.effect(
  "a published snapshot holds none of what its owner left out or what identifies them",
  () =>
    Effect.gen(function* () {
      const snapshots = yield* Snapshots.ThreadSnapshots;
      const draft = yield* snapshots.prepare(capturedOnly);
      assert.strictEqual(draft.credentialScan, "findings");
      assert.deepStrictEqual(
        new Set(draft.findings.map((finding) => finding.kind)),
        new Set(["path", "email", "ip", "hostname", "credential"]),
      );
      // The owner's client gets the draft, but never a credential whole, and no image bytes.
      assert.isFalse(draft.document.includes(TOKEN));
      assert.isFalse(draft.document.includes(SKIPPED_IMAGE));
      assert.isFalse(draft.findings.some((finding) => finding.label.includes(TOKEN)));

      const { code, path } = yield* snapshots.publish({
        draftId: draft.draftId,
        unmaskIds: [],
        ...shapedOff,
      });
      assert.strictEqual(path, `/s/${code}`);
      const html = yield* publishedText(code);
      for (const canary of [
        TOKEN,
        EMAIL,
        CUT_EMAIL,
        PRIVATE_IP,
        HOSTNAME,
        USERNAME,
        HOME,
        WORKTREE,
        FILE_TEXT,
        OUTPUT_TEXT,
        REASONING_TEXT,
        PLAN_TEXT,
      ]) {
        assert.isFalse(html.includes(canary), `leaked ${canary}`);
      }
      assert.isTrue(html.includes("‹secret›"));
      assert.isTrue(html.includes("‹email›"));
      // The checkout's own paths read relative to it, and the bare root as `.`.
      assert.isTrue(html.includes("Opened README.md"));
      assert.isTrue(html.includes("Root `.`"));
      // A diff is part of the turn that made it.
      assert.isTrue(html.includes(DIFF_TEXT));
      // `<` never reaches the page as itself inside the document, so it cannot close the script.
      const embedded = html.slice(html.indexOf('id="t3-snapshot">'), html.lastIndexOf("</script>"));
      assert.isFalse(embedded.includes("</"));
    }).pipe(Effect.provide(layerSnapshots)),
);

it.effect("what the owner turns on is kept, and an unmasked finding is restored", () =>
  Effect.gen(function* () {
    const snapshots = yield* Snapshots.ThreadSnapshots;
    const draft = yield* snapshots.prepare({
      threadId,
      includeToolOutput: true,
      includeFiles: [FILE_PATH],
    });
    const email = draft.findings.find((finding) => finding.kind === "email");
    assert.isDefined(email);
    const { code } = yield* snapshots.publish({
      draftId: draft.draftId,
      unmaskIds: [email!.id],
      includeReasoning: true,
      includePlans: true,
      excludeRunIds: [],
    });
    const html = yield* publishedText(code);
    for (const kept of [OUTPUT_TEXT, REASONING_TEXT, PLAN_TEXT, DIFF_TEXT, FILE_TEXT, EMAIL]) {
      assert.isTrue(html.includes(kept), `lost ${kept}`);
    }
    assert.isFalse(html.includes(TOKEN));
    assert.isFalse(html.includes(PRIVATE_IP));
  }).pipe(Effect.provide(layerSnapshots)),
);

it.effect("a turn left out takes its messages and attachments with it", () =>
  Effect.gen(function* () {
    const snapshots = yield* Snapshots.ThreadSnapshots;
    const kept = yield* snapshots.prepare(capturedOnly);
    const all = yield* publishedText(
      (yield* snapshots.publish({ draftId: kept.draftId, unmaskIds: [], ...shapedOff })).code,
    );
    assert.isTrue(all.includes(SKIPPED_TEXT));
    assert.isTrue(all.includes(SKIPPED_IMAGE));

    const draft = yield* snapshots.prepare(capturedOnly);
    const { code } = yield* snapshots.publish({
      draftId: draft.draftId,
      unmaskIds: [],
      ...shapedOff,
      excludeRunIds: ["run:2"],
    });
    const html = yield* publishedText(code);
    assert.isFalse(html.includes(SKIPPED_TEXT));
    assert.isFalse(html.includes(SKIPPED_IMAGE));
    assert.isTrue(html.includes("README.md"));

    const other = yield* snapshots.prepare(capturedOnly);
    const unknownFinding = yield* snapshots
      .publish({ draftId: other.draftId, unmaskIds: ["f999"], ...shapedOff })
      .pipe(Effect.flip);
    assert.strictEqual(unknownFinding.reason, "invalid_selection");
  }).pipe(Effect.provide(layerSnapshots)),
);

it.effect("a snapshot keeps opening in the viewer that made it after the viewer changes", () =>
  Effect.gen(function* () {
    const snapshots = yield* Snapshots.ThreadSnapshots;
    const fs = yield* FileSystem.FileSystem;
    const { staticDir } = yield* ServerConfig.ServerConfig;
    const publishNow = Effect.gen(function* () {
      const draft = yield* snapshots.prepare(capturedOnly);
      return (yield* snapshots.publish({ draftId: draft.draftId, unmaskIds: [], ...shapedOff }))
        .code;
    });
    const first = yield* publishNow;
    yield* fs.writeFileString(
      `${staticDir}/snapshot-viewer.html`,
      "<!doctype html><html><body>VIEWER_TWO<!--T3_SNAPSHOT_SLOT--></body></html>",
    );
    const second = yield* publishNow;
    assert.isFalse((yield* publishedText(first)).includes("VIEWER_TWO"));
    assert.isTrue((yield* publishedText(second)).includes("VIEWER_TWO"));
    yield* snapshots.revoke(second);
    assert.isFalse((yield* publishedText(first)).includes("VIEWER_TWO"));
  }).pipe(Effect.provide(layerSnapshots)),
);

it.effect("a draft is spent by publishing, and a revoked link opens nothing", () =>
  Effect.gen(function* () {
    const snapshots = yield* Snapshots.ThreadSnapshots;
    const draft = yield* snapshots.prepare(capturedOnly);
    const { code } = yield* snapshots.publish({
      draftId: draft.draftId,
      unmaskIds: [],
      ...shapedOff,
    });
    const again = yield* snapshots
      .publish({ draftId: draft.draftId, unmaskIds: [], ...shapedOff })
      .pipe(Effect.flip);
    assert.strictEqual(again.reason, "draft_unavailable");
    assert.deepStrictEqual(
      (yield* snapshots.list({ threadId })).map((entry) => entry.code),
      [code],
    );

    const { handler, dispose } = HttpRouter.toWebHandler(
      ThreadSnapshotHttp.layer.pipe(
        Layer.provideMerge(Layer.succeed(Snapshots.ThreadSnapshots, snapshots)),
        Layer.provideMerge(Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer)),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));

    const opened = yield* Effect.promise(() => handler(new Request(`http://localhost/s/${code}`)));
    assert.strictEqual(opened.status, 200);
    assert.strictEqual(opened.headers.get("content-security-policy"), THREAD_SNAPSHOT_CSP);
    assert.include(THREAD_SNAPSHOT_CSP, "connect-src 'none'");
    assert.strictEqual(opened.headers.get("x-robots-tag"), "noindex, nofollow");
    assert.strictEqual(opened.headers.get("referrer-policy"), "no-referrer");
    assert.match(opened.headers.get("cache-control") ?? "", /^private, max-age=\d+$/);
    assert.include(opened.headers.get("content-type") ?? "", "text/html");
    const body = yield* Effect.promise(() => opened.text());
    assert.include(body, 'id="t3-snapshot"');

    const download = yield* Effect.promise(() =>
      handler(new Request(`http://localhost/s/${code}?download=1`)),
    );
    assert.include(download.headers.get("content-disposition") ?? "", "attachment");

    assert.deepStrictEqual(yield* snapshots.revoke(code), { status: "revoked", code });
    const gone = yield* Effect.promise(() => handler(new Request(`http://localhost/s/${code}`)));
    assert.strictEqual(gone.status, 404);
    const unknown = yield* Effect.promise(() =>
      handler(new Request("http://localhost/s/not-a-code")),
    );
    assert.strictEqual(unknown.status, 404);
    assert.strictEqual(unknown.headers.get("x-robots-tag"), "noindex, nofollow");
    const missing = yield* snapshots.revoke(code).pipe(Effect.flip);
    assert.strictEqual(missing.reason, "snapshot_unavailable");
    assert.deepStrictEqual(yield* snapshots.list({}), []);
  }).pipe(Effect.scoped, Effect.provide(layerSnapshots)),
);

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for snapshots"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerServices = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerServer = layerViewer.pipe(Layer.provideMerge(layerServices));
const layerLive = Snapshots.layerLive.pipe(
  Layer.provide(ProviderRegistry.layerEmpty),
  Layer.provideMerge(
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-snapshots" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: SqlitePersistence.layerConfig.pipe(Layer.provide(layerServer), Layer.orDie),
        runEffectWorker: false,
      },
    ),
  ),
  Layer.provideMerge(layerServer),
);

// The real child process, database file and scanner. The scanner is found on PATH or downloaded
// against its pinned checksum. Where neither works the draft says so, which the design allows.
it.live("a stored thread is prepared and published by the child process", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create:snapshot"),
      threadId,
      projectId: ProjectId.make("project:snapshot"),
      title: "Stored thread",
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("message:snapshot"),
      threadId,
      messageId: MessageId.make("message:snapshot"),
      text: `STORED_TEXT Mail ${EMAIL}. Token ${TOKEN}.`,
      attachments: [],
      dispatchMode: { type: "defer_start" },
      createdBy: "user",
      creationSource: "web",
    });

    const snapshots = yield* Snapshots.ThreadSnapshots;
    const draft = yield* snapshots.prepare(capturedOnly);
    const { code, title } = yield* snapshots.publish({
      draftId: draft.draftId,
      unmaskIds: [],
      ...shapedOff,
    });
    assert.strictEqual(title, "Stored thread");
    const html = yield* publishedText(code);
    assert.include(html, "STORED_TEXT");
    assert.isFalse(html.includes(EMAIL));
    assert.strictEqual(html.includes(TOKEN), draft.credentialScan === "unavailable");

    // The child's own refusal arrives as the reason the client shows.
    const missing = yield* snapshots
      .prepare({ ...capturedOnly, threadId: ThreadId.make("thread:missing") })
      .pipe(Effect.flip);
    assert.strictEqual(missing.reason, "thread_unavailable");
  }).pipe(Effect.provide(layerLive)),
);
