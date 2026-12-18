import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { GUIDE_SNAPSHOT_FORMAT } from "@t3tools/contracts/guideSnapshot";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { THREAD_SNAPSHOT_CSP } from "@t3tools/contracts/threadSnapshot";
import { type PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../../config.ts";
import * as GuideSnapshotCapture from "./GuideSnapshotCapture.ts";
import * as Guides from "./GuideSnapshots.ts";
import * as ThreadSnapshotHttp from "./ThreadSnapshotHttp.ts";
import * as ThreadSnapshotStore from "./ThreadSnapshotStore.ts";
import * as Snapshots from "./ThreadSnapshots.ts";

const HOME = "/home/tester";
const WORKTREE = "/home/tester/work/app";
const GUIDE_CHECKOUT = "/var/tmp/t3-worktrees/review-guide-x1";
const PATCH = [
  "diff --git a/src/app.ts b/src/app.ts",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1 +1 @@",
  "-old",
  "+PATCH_BODY_CANARY",
  "",
].join("\n");

const guide: PullRequestReviewGuide = {
  headSha: "4f2c9a1e0b",
  generatedAt: "2026-12-01T00:00:00.000Z",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt" },
  stops: [
    {
      title: "Start here",
      summary: `Built in ${WORKTREE}/src from ${GUIDE_CHECKOUT}/src/app.ts and cached in ${HOME}/.cache/app.`,
      attention: null,
      excerpts: [{ path: "src/app.ts", side: "new", start: 1, end: 1, caption: "The change" }],
      files: [],
      notes: [],
      questions: [],
    },
  ],
};

const layerCapture = Layer.succeed(
  GuideSnapshotCapture.GuideSnapshotCapture,
  GuideSnapshotCapture.GuideSnapshotCapture.of({
    capture: () =>
      Effect.succeed({
        pullRequest: {
          repository: "acme/app",
          number: 61,
          title: "Canary pull request",
          url: "https://example.com/acme/app/pull/61",
        },
        guide,
        files: { "src/app.ts": { patch: PATCH } },
        workspaceRoot: WORKTREE,
        host: "example.com",
        worktreesDirectories: ["/var/tmp/t3-worktrees"],
      }),
  }),
);

const layerViewer = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-guide-viewer-" });
    yield* fs.writeFileString(
      `${staticDir}/snapshot-viewer.html`,
      "<!doctype html><html><body><!--T3_SNAPSHOT_SLOT--></body></html>",
    );
    return ServerConfig.ServerConfig.of({ ...config, staticDir });
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-guide-test-" })));

const layerGuides = Guides.layer.pipe(
  Layer.provideMerge(ThreadSnapshotStore.layerGuides),
  Layer.provideMerge(ThreadSnapshotStore.layer),
  Layer.provide(layerCapture),
  Layer.provideMerge(layerViewer),
  Layer.provide(Layer.succeed(HostProcess.HomeDirectory, HOME)),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const reference = {
  projectId: ProjectId.make("project:guide"),
  repository: "acme/app",
  number: 61,
};

describe("GuideSnapshots", () => {
  it.effect("a shared guide carries its diff and none of the owner's local paths", () =>
    Effect.gen(function* () {
      const guides = yield* Guides.GuideSnapshots;
      const draft = yield* guides.prepare(reference);
      // The preview is the published text, so it is scrubbed before the owner sees it.
      assert.isFalse(draft.document.includes(HOME));
      assert.isFalse(draft.document.includes(GUIDE_CHECKOUT));
      assert.include(draft.document, "Built in src from src/app.ts and cached in ~/.cache/app.");
      assert.include(draft.document, GUIDE_SNAPSHOT_FORMAT);
      assert.include(draft.document, "PATCH_BODY_CANARY");

      const { code } = yield* guides.publish({ draftId: draft.draftId });
      const page = yield* guides.page(code);
      assert.isNotNull(page);
      const html = new TextDecoder().decode(page!);
      assert.isFalse(html.includes(HOME));
      assert.include(html, "PATCH_BODY_CANARY");
      assert.include(html, 'id="t3-snapshot"');
      const embedded = html.slice(html.indexOf('id="t3-snapshot">'), html.lastIndexOf("</script>"));
      assert.isFalse(embedded.includes("</"));
    }).pipe(Effect.provide(layerGuides)),
  );

  it.effect("guide links list by pull request, open at /s, and stop when revoked", () =>
    Effect.gen(function* () {
      const guides = yield* Guides.GuideSnapshots;
      const draft = yield* guides.prepare(reference);
      const published = yield* guides.publish({ draftId: draft.draftId });
      assert.strictEqual(published.path, `/s/${published.code}`);
      assert.strictEqual(published.headSha, guide.headSha);
      assert.strictEqual(published.title, "Canary pull request");
      const again = yield* guides.publish({ draftId: draft.draftId }).pipe(Effect.flip);
      assert.strictEqual(again.reason, "draft_unavailable");

      const codes = (pullRequest?: { repository: string; number: number }) =>
        guides
          .list(pullRequest === undefined ? {} : { pullRequest })
          .pipe(Effect.map((entries) => entries.map((entry) => entry.code)));
      assert.deepStrictEqual(yield* codes(), [published.code]);
      assert.deepStrictEqual(yield* codes({ repository: "acme/app", number: 61 }), [
        published.code,
      ]);
      assert.deepStrictEqual(yield* codes({ repository: "acme/app", number: 62 }), []);
      // Thread links keep their own folder: a guide never lists among them.
      assert.deepStrictEqual(yield* (yield* ThreadSnapshotStore.ThreadSnapshotStore).list, []);

      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The /s route reads thread pages first; this test publishes no thread.
      const threads = Snapshots.ThreadSnapshots.of({
        prepare: () => Effect.die("unused"),
        publish: () => Effect.die("unused"),
        list: () => Effect.succeed([]),
        revoke: () => Effect.die("unused"),
        page: () => Effect.succeed(null),
      });
      const { handler, dispose } = HttpRouter.toWebHandler(
        ThreadSnapshotHttp.layer.pipe(
          Layer.provideMerge(Layer.succeed(Snapshots.ThreadSnapshots, threads)),
          Layer.provideMerge(Layer.succeed(Guides.GuideSnapshots, guides)),
          Layer.provideMerge(Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer)),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const open = (query = "") =>
        Effect.promise(() => handler(new Request(`http://localhost${published.path}${query}`)));

      const opened = yield* open();
      assert.strictEqual(opened.status, 200);
      assert.strictEqual(opened.headers.get("content-security-policy"), THREAD_SNAPSHOT_CSP);
      assert.strictEqual(opened.headers.get("x-robots-tag"), "noindex, nofollow");
      assert.include(yield* Effect.promise(() => opened.text()), "PATCH_BODY_CANARY");
      const download = yield* open("?download=1");
      assert.include(download.headers.get("content-disposition") ?? "", "guide-snapshot.html");

      assert.deepStrictEqual(yield* guides.revoke(published.code), {
        status: "revoked",
        code: published.code,
      });
      assert.strictEqual((yield* open()).status, 404);
      const missing = yield* guides.revoke(published.code).pipe(Effect.flip);
      assert.strictEqual(missing.reason, "snapshot_unavailable");
      assert.deepStrictEqual(yield* codes(), []);
    }).pipe(Effect.scoped, Effect.provide(layerGuides)),
  );
});

describe("patchSectionsByPath", () => {
  it("keys each file's section by the path the guide names it by", () => {
    const patch = [
      "diff --git a/src/kept.ts b/src/kept.ts",
      "index 1..2 100644",
      "--- a/src/kept.ts",
      "+++ b/src/kept.ts",
      "@@ -1,2 +1,2 @@",
      "--- a/not-a-header",
      "+++ b/not-a-header",
      "diff --git a/src/gone.ts b/src/gone.ts",
      "deleted file mode 100644",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-gone",
      "diff --git a/old name.ts b/new name.ts",
      "similarity index 100%",
      "rename from old name.ts",
      "rename to new name.ts",
      'diff --git "a/tab\\there.ts" "b/tab\\there.ts"',
      '--- "a/tab\\there.ts"',
      '+++ "b/tab\\there.ts"',
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    const sections = GuideSnapshotCapture.patchSectionsByPath(patch);
    assert.deepStrictEqual(
      [...sections.keys()],
      ["src/kept.ts", "src/gone.ts", "new name.ts", "tab\there.ts"],
    );
    assert.include(sections.get("src/kept.ts")!, "+++ b/not-a-header");
    assert.isFalse(sections.get("src/kept.ts")!.includes("src/gone.ts"));
    assert.isTrue(sections.get("src/gone.ts")!.endsWith("-gone\n"));
  });
});

describe("trimPatchToRanges", () => {
  it("keeps only the hunks a guide excerpt or note points at", () => {
    const section = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,2 @@",
      " a",
      "-SHOWN_OLD",
      "+SHOWN_NEW",
      "@@ -40,2 +40,2 @@",
      " b",
      "-HIDDEN_OLD",
      "+HIDDEN_NEW",
      "",
    ].join("\n");
    const trimmed = GuideSnapshotCapture.trimPatchToRanges(section, [
      { side: "new", start: 2, end: 2 },
    ]);
    assert.include(trimmed!, "+++ b/src/app.ts");
    assert.include(trimmed!, "SHOWN_NEW");
    assert.isFalse(trimmed!.includes("HIDDEN"));
    assert.isNull(
      GuideSnapshotCapture.trimPatchToRanges(section, [{ side: "old", start: 90, end: 95 }]),
    );
  });
});
