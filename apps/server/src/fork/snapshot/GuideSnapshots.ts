import {
  GUIDE_SNAPSHOT_FORMAT,
  GuideSnapshotError,
  type GuideSnapshotDocument,
  type GuideSnapshotDraft,
  type GuideSnapshotListInput,
  type GuideSnapshotPrepareInput,
  type GuideSnapshotPublished,
  type GuideSnapshotPublishInput,
  type GuideSnapshotRevoked,
} from "@t3tools/contracts/guideSnapshot";
import { THREAD_SNAPSHOT_ROUTE_PREFIX } from "@t3tools/contracts/threadSnapshot";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as GuideSnapshotCapture from "./GuideSnapshotCapture.ts";
import * as ThreadSnapshotStore from "./ThreadSnapshotStore.ts";
import { makeDraftShelf, makePageReader, makeViewerReader, scriptJson } from "./snapshotPages.ts";
import { scrubLocalPaths } from "./threadSnapshotRedaction.ts";

const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;

export class GuideSnapshots extends Context.Service<
  GuideSnapshots,
  {
    readonly prepare: (
      input: GuideSnapshotPrepareInput,
    ) => Effect.Effect<GuideSnapshotDraft, GuideSnapshotError>;
    readonly publish: (
      input: GuideSnapshotPublishInput,
    ) => Effect.Effect<GuideSnapshotPublished, GuideSnapshotError>;
    readonly list: (
      input: GuideSnapshotListInput,
    ) => Effect.Effect<ReadonlyArray<GuideSnapshotPublished>>;
    readonly revoke: (code: string) => Effect.Effect<GuideSnapshotRevoked, GuideSnapshotError>;
    /** The page for a code, its viewer and document joined, or null when there is none. */
    readonly page: (code: string) => Effect.Effect<Uint8Array | null>;
  }
>()("t3/fork/snapshot/GuideSnapshots") {}

const published = (
  code: string,
  meta: ThreadSnapshotStore.GuideSnapshotMeta,
): GuideSnapshotPublished => ({
  status: "published",
  code,
  path: `${THREAD_SNAPSHOT_ROUTE_PREFIX}/${code}`,
  pullRequest: meta.pullRequest,
  title: meta.title,
  headSha: meta.headSha,
  createdAt: meta.createdAt,
  sizeBytes: meta.sizeBytes,
});

/** Every string in a JSON value, keys included, passed through `scrub`. */
function mapStrings(value: unknown, scrub: (text: string) => string): unknown {
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, scrub));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [scrub(key), mapStrings(item, scrub)]),
    );
  }
  return value;
}

/**
 * The `review-guide-*` checkouts the guide was written in, as the text names them: each is a
 * checkout root to scrub like the project's own, however far it sits from the home directory.
 */
function guideCheckoutRoots(
  document: unknown,
  worktreesDirectories: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const patterns = worktreesDirectories.map(
    (directory) =>
      new RegExp(
        `${escapeRegExp(directory.replace(/[\\/]+$/, ""))}[\\\\/]review-guide-[^\\\\/\\s"'\`<>()]+`,
        "g",
      ),
  );
  const roots = new Set<string>();
  mapStrings(document, (text) => {
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) roots.add(match[0]);
    }
    return text;
  });
  return [...roots];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The draft travels as text, so the dialog previews the JSON the page will embed. */
const draftJson = (document: GuideSnapshotDocument) => JSON.stringify(document);

const make = Effect.gen(function* () {
  const capture = yield* GuideSnapshotCapture.GuideSnapshotCapture;
  const store = yield* ThreadSnapshotStore.GuideSnapshotStore;
  const readViewer = yield* makeViewerReader;
  const readPage = yield* makePageReader;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const random = yield* SecureRandom.SecureRandom;
  const drafts = makeDraftShelf<{
    readonly document: GuideSnapshotDocument;
    readonly host: string | null;
  }>();

  const prepare = Effect.fn("GuideSnapshots.prepare")(function* (input: GuideSnapshotPrepareInput) {
    const captured = yield* capture.capture(input);
    const now = yield* Clock.currentTimeMillis;
    const raw = {
      format: GUIDE_SNAPSHOT_FORMAT,
      version: 1,
      capturedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      pullRequest: captured.pullRequest,
      guide: captured.guide,
      files: captured.files,
    } satisfies GuideSnapshotDocument;
    const context = {
      homeDirectory,
      workspaceRoots: [
        ...(captured.workspaceRoot === null ? [] : [captured.workspaceRoot]),
        ...guideCheckoutRoots(raw, captured.worktreesDirectories),
      ],
    };
    // Built from the guide's own schema types, so scrubbing strings keeps its shape.
    const document = mapStrings(raw, (text) =>
      scrubLocalPaths(text, context),
    ) as GuideSnapshotDocument;
    const draftId = Buffer.from(yield* random.randomBytes(16)).toString("base64url");
    const expiresAt = drafts.put(draftId, { document, host: captured.host }, now);
    return {
      status: "draft",
      draftId,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
      document: draftJson(document),
      sizeBytes: Buffer.byteLength(scriptJson(document)),
    } satisfies GuideSnapshotDraft;
  });

  const publish = Effect.fn("GuideSnapshots.publish")(function* (input: GuideSnapshotPublishInput) {
    const now = yield* Clock.currentTimeMillis;
    const draft = drafts.get(input.draftId, now);
    if (draft === undefined) return yield* new GuideSnapshotError({ reason: "draft_unavailable" });
    const document = Buffer.from(scriptJson(draft.document));
    if (document.length > MAX_DOCUMENT_BYTES) {
      return yield* new GuideSnapshotError({ reason: "capture_failed" });
    }
    const viewer = yield* readViewer;
    if (viewer === null) return yield* new GuideSnapshotError({ reason: "viewer_unavailable" });
    const meta = {
      pullRequest: {
        ...(draft.host === null ? {} : { host: draft.host }),
        repository: draft.document.pullRequest.repository,
        number: draft.document.pullRequest.number,
      },
      title: draft.document.pullRequest.title,
      headSha: draft.document.guide.headSha,
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      sizeBytes: document.length,
      viewer: viewer.hash,
    };
    const code = yield* store.write({ document, viewer, meta });
    drafts.remove(input.draftId);
    return published(code, meta);
  });

  const list = Effect.fn("GuideSnapshots.list")(function* (input: GuideSnapshotListInput) {
    const entries = yield* store.list;
    const wanted = input.pullRequest;
    return entries
      .filter(
        ({ meta }) =>
          wanted === undefined ||
          (meta.pullRequest.repository === wanted.repository &&
            meta.pullRequest.number === wanted.number &&
            (wanted.host === undefined ||
              meta.pullRequest.host === undefined ||
              meta.pullRequest.host === wanted.host)),
      )
      .map(({ code, meta }) => published(code, meta));
  });

  const revoke = Effect.fn("GuideSnapshots.revoke")(function* (code: string) {
    if (!(yield* store.remove(code))) {
      return yield* new GuideSnapshotError({ reason: "snapshot_unavailable" });
    }
    return { status: "revoked", code } satisfies GuideSnapshotRevoked;
  });

  const page = Effect.fn("GuideSnapshots.page")(function* (code: string) {
    const files = yield* store.files(code);
    return files === null ? null : yield* readPage(files);
  });

  return GuideSnapshots.of({ prepare, publish, list, revoke, page });
});

export const layer = Layer.effect(GuideSnapshots, make);

export const layerLive = layer.pipe(
  Layer.provide(Layer.mergeAll(GuideSnapshotCapture.layer, ThreadSnapshotStore.layerGuides)),
);
