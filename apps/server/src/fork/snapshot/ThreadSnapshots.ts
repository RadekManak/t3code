import {
  THREAD_SNAPSHOT_ROUTE_PREFIX,
  ThreadSnapshotError,
  type ThreadSnapshotCredentialScan,
  type ThreadSnapshotDraft,
  type ThreadSnapshotFinding,
  type ThreadSnapshotOptions,
  type ThreadSnapshotPrepareInput,
  type ThreadSnapshotPublished,
  type ThreadSnapshotPublishInput,
  type ThreadSnapshotRevoked,
  type ThreadSnapshotVariant,
} from "@t3tools/contracts/threadSnapshot";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  resolveSnapshot,
  shapeSnapshot,
  type SnapshotJson,
} from "@t3tools/shared/fork/threadSnapshot";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as Gitleaks from "./Gitleaks.ts";
import * as ThreadSnapshotCapture from "./ThreadSnapshotCapture.ts";
import * as ThreadSnapshotStore from "./ThreadSnapshotStore.ts";
import { makeDraftShelf, makePageReader, makeViewerReader, scriptJson } from "./snapshotPages.ts";
import { documentStrings, markDocument, scanStrings } from "./threadSnapshotRedaction.ts";

const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;

/** Prepared and not yet published: the marked capture, and what was found in it. */
interface Draft {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly includeToolOutput: boolean;
  readonly includeFiles: ReadonlyArray<string>;
  readonly document: SnapshotJson;
  readonly findings: ReadonlyArray<ThreadSnapshotFinding>;
  readonly variants: ReadonlyArray<ThreadSnapshotVariant>;
}

export class ThreadSnapshots extends Context.Service<
  ThreadSnapshots,
  {
    readonly prepare: (
      input: ThreadSnapshotPrepareInput,
    ) => Effect.Effect<ThreadSnapshotDraft, ThreadSnapshotError>;
    readonly publish: (
      input: ThreadSnapshotPublishInput,
    ) => Effect.Effect<ThreadSnapshotPublished, ThreadSnapshotError>;
    readonly list: (input: {
      readonly threadId?: ThreadId | undefined;
    }) => Effect.Effect<ReadonlyArray<ThreadSnapshotPublished>>;
    readonly revoke: (code: string) => Effect.Effect<ThreadSnapshotRevoked, ThreadSnapshotError>;
    /** The page for a code, its viewer and document joined, or null when there is none. */
    readonly page: (code: string) => Effect.Effect<Uint8Array | null>;
  }
>()("t3/fork/snapshot/ThreadSnapshots") {}

const published = (
  code: string,
  meta: ThreadSnapshotStore.SnapshotMeta,
): ThreadSnapshotPublished => ({
  status: "published",
  code,
  path: `${THREAD_SNAPSHOT_ROUTE_PREFIX}/${code}`,
  threadId: meta.threadId,
  title: meta.title,
  createdAt: meta.createdAt,
  sizeBytes: meta.sizeBytes,
  options: meta.options,
});

const isRecord = (value: SnapshotJson | undefined): value is { [key: string]: SnapshotJson } =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The draft as the review sheet gets it: the images' bytes stay on the server, which the
 * preview shows from the thread's own assets instead, and only their sizes go.
 */
function withoutAssetBytes(document: SnapshotJson) {
  const assetBytes: Record<string, number> = {};
  if (!isRecord(document)) return { document, assetBytes };
  const strip = (section: "attachments" | "media") => {
    const assets = document[section];
    if (!isRecord(assets)) return assets ?? {};
    return Object.fromEntries(
      Object.entries(assets).map(([key, asset]) => {
        if (!isRecord(asset) || typeof asset.dataUri !== "string") return [key, asset];
        assetBytes[`${section}/${key}`] = asset.dataUri.length;
        return [key, { ...asset, dataUri: asset.dataUri.slice(0, asset.dataUri.indexOf(",") + 1) }];
      }),
    );
  };
  return {
    document: { ...document, attachments: strip("attachments"), media: strip("media") },
    assetBytes,
  };
}

/** The draft travels as text, so the client parses the same JSON the server will shape. */
const draftJson = (document: SnapshotJson) => JSON.stringify(document);

const make = Effect.gen(function* () {
  const capture = yield* ThreadSnapshotCapture.ThreadSnapshotCapture;
  const store = yield* ThreadSnapshotStore.ThreadSnapshotStore;
  const gitleaks = yield* Gitleaks.Gitleaks;
  const readViewer = yield* makeViewerReader;
  const readPage = yield* makePageReader;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostname = yield* HostProcess.Hostname;
  const username = yield* HostProcess.Username;
  const random = yield* SecureRandom.SecureRandom;
  const drafts = makeDraftShelf<Draft>();

  const prepare = Effect.fn("ThreadSnapshots.prepare")(function* (
    input: ThreadSnapshotPrepareInput,
  ) {
    const captured = yield* capture.capture({
      threadId: input.threadId,
      includeToolOutput: input.includeToolOutput,
      includeFiles: input.includeFiles,
    });
    const scan = yield* gitleaks.scan(documentStrings(captured.document));
    const secrets = scan.status === "scanned" ? scan.secrets : [];
    const plan = scanStrings(captured.document, {
      homeDirectory,
      hostname,
      ...(username === null ? {} : { username }),
      workspaceRoots: captured.workspaceRoots,
      secrets,
    });
    const marked = markDocument(captured.document, plan);
    const credentialScan: ThreadSnapshotCredentialScan =
      scan.status === "unavailable" ? "unavailable" : secrets.length > 0 ? "findings" : "clean";
    const now = yield* Clock.currentTimeMillis;
    const draftId = Buffer.from(yield* random.randomBytes(16)).toString("base64url");
    const expiresAt = drafts.put(
      draftId,
      {
        threadId: input.threadId,
        title: captured.title,
        includeToolOutput: input.includeToolOutput,
        includeFiles: input.includeFiles,
        document: marked.document,
        findings: plan.findings,
        variants: marked.variants,
      },
      now,
    );
    const sent = withoutAssetBytes(marked.document);
    return {
      status: "draft",
      draftId,
      threadId: input.threadId,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
      findings: plan.findings,
      variants: marked.variants,
      document: draftJson(sent.document),
      assetBytes: sent.assetBytes,
      candidateFiles: captured.candidateFiles,
      credentialScan,
    } satisfies ThreadSnapshotDraft;
  });

  const publish = Effect.fn("ThreadSnapshots.publish")(function* (
    input: ThreadSnapshotPublishInput,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const draft = drafts.get(input.draftId, now);
    if (draft === undefined) return yield* new ThreadSnapshotError({ reason: "draft_unavailable" });
    const known = new Set(draft.findings.map((finding) => finding.id));
    if (input.unmaskIds.some((id) => !known.has(id))) {
      return yield* new ThreadSnapshotError({ reason: "invalid_selection" });
    }

    const shaped = shapeSnapshot(draft.document, {
      includeToolOutput: draft.includeToolOutput,
      includeReasoning: input.includeReasoning,
      includePlans: input.includePlans,
      excludeRunIds: new Set(input.excludeRunIds),
    });
    const document = Buffer.from(
      scriptJson(resolveSnapshot(shaped, draft.variants, new Set(input.unmaskIds))),
    );
    if (document.length > MAX_DOCUMENT_BYTES) {
      return yield* new ThreadSnapshotError({ reason: "capture_failed" });
    }
    const viewer = yield* readViewer;
    if (viewer === null) return yield* new ThreadSnapshotError({ reason: "viewer_unavailable" });
    const options: ThreadSnapshotOptions = {
      includeToolOutput: draft.includeToolOutput,
      includeReasoning: input.includeReasoning,
      includePlans: input.includePlans,
      includeFiles: draft.includeFiles,
      excludeRunIds: input.excludeRunIds,
    };
    const meta = {
      threadId: draft.threadId,
      title: draft.title,
      createdAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      options,
      sizeBytes: document.length,
      viewer: viewer.hash,
    };
    const code = yield* store.write({ document, viewer, meta });
    drafts.remove(input.draftId);
    return published(code, meta);
  });

  const list = Effect.fn("ThreadSnapshots.list")(function* (input: {
    readonly threadId?: ThreadId | undefined;
  }) {
    const entries = yield* store.list;
    return entries
      .filter(({ meta }) => input.threadId === undefined || meta.threadId === input.threadId)
      .map(({ code, meta }) => published(code, meta));
  });

  const revoke = Effect.fn("ThreadSnapshots.revoke")(function* (code: string) {
    if (!(yield* store.remove(code))) {
      return yield* new ThreadSnapshotError({ reason: "snapshot_unavailable" });
    }
    return { status: "revoked", code } satisfies ThreadSnapshotRevoked;
  });

  const page = Effect.fn("ThreadSnapshots.page")(function* (code: string) {
    const files = yield* store.files(code);
    return files === null ? null : yield* readPage(files);
  });

  return ThreadSnapshots.of({ prepare, publish, list, revoke, page });
});

export const layer = Layer.effect(ThreadSnapshots, make);

/** The service with the capture, store and scanner it reads through. */
export const layerLive = layer.pipe(
  Layer.provide(
    Layer.mergeAll(ThreadSnapshotCapture.layer, ThreadSnapshotStore.layer, Gitleaks.layer),
  ),
);
