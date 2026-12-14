// oxlint-disable effecttsgo/node-builtin-import -- synchronous sha256 and random codes in plain helpers; the viewer hash keys files on disk.
import * as NodeCrypto from "node:crypto";

import {
  THREAD_SNAPSHOT_ROUTE_PREFIX,
  THREAD_SNAPSHOT_SCRIPT_ID,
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as Gitleaks from "./Gitleaks.ts";
import * as ThreadSnapshotCapture from "./ThreadSnapshotCapture.ts";
import * as ThreadSnapshotStore from "./ThreadSnapshotStore.ts";
import { documentStrings, markDocument, scanStrings } from "./threadSnapshotRedaction.ts";

const VIEWER_FILE = "snapshot-viewer.html";
const SLOT = "<!--T3_SNAPSHOT_SLOT-->";
const DRAFT_TTL_MS = 15 * 60 * 1000;
const MAX_DRAFTS = 16;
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
  readonly expiresAt: number;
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

/** JSON that cannot close the script element it sits in, or open a comment there. */
const scriptJson = (document: SnapshotJson) => JSON.stringify(document).replaceAll("<", "\\u003c");

const make = Effect.gen(function* () {
  const capture = yield* ThreadSnapshotCapture.ThreadSnapshotCapture;
  const store = yield* ThreadSnapshotStore.ThreadSnapshotStore;
  const gitleaks = yield* Gitleaks.Gitleaks;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostname = yield* HostProcess.Hostname;
  const username = yield* HostProcess.Username;
  const random = yield* SecureRandom.SecureRandom;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const viewerUnavailable = new ThreadSnapshotError({ reason: "viewer_unavailable" });

  const drafts = new Map<string, Draft>();
  const dropExpired = (now: number) => {
    for (const [id, draft] of drafts) {
      if (draft.expiresAt <= now) drafts.delete(id);
    }
  };

  /** This build's viewer: one HTML file with a slot for the document, beside the web app. */
  const currentViewer = Effect.gen(function* () {
    // Dev serves the app from Vite, so there may be a viewer build without an index.html beside it.
    const staticDir =
      config.staticDir ??
      (yield* ServerConfig.resolveStaticDir().pipe(Effect.provideContext(services))) ??
      path.resolve(import.meta.dirname, "../../../../web/dist");
    const html = yield* fs.readFile(path.join(staticDir, VIEWER_FILE)).pipe(
      Effect.tapError((cause) => Effect.logWarning("No snapshot viewer build.", { cause })),
      Effect.mapError(() => viewerUnavailable),
    );
    const text = new TextDecoder().decode(html);
    const at = text.indexOf(SLOT);
    if (at < 0 || text.indexOf(SLOT, at + 1) >= 0) return yield* viewerUnavailable;
    return { hash: NodeCrypto.createHash("sha256").update(html).digest("hex"), html };
  });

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
    dropExpired(now);
    if (drafts.size >= MAX_DRAFTS) {
      const oldest = drafts.keys().next();
      if (!oldest.done) drafts.delete(oldest.value);
    }
    const draftId = Buffer.from(yield* random.randomBytes(16)).toString("base64url");
    const expiresAt = now + DRAFT_TTL_MS;
    drafts.set(draftId, {
      threadId: input.threadId,
      title: captured.title,
      includeToolOutput: input.includeToolOutput,
      includeFiles: input.includeFiles,
      document: marked.document,
      findings: plan.findings,
      variants: marked.variants,
      expiresAt,
    });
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
    dropExpired(now);
    const draft = drafts.get(input.draftId);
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
    const viewer = yield* currentViewer;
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
    drafts.delete(input.draftId);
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
    if (files === null) return null;
    return yield* Effect.gen(function* () {
      const viewer = yield* fs.readFileString(files.viewer);
      const document = yield* fs.readFileString(files.document);
      const at = viewer.indexOf(SLOT);
      if (at < 0) return null;
      return Buffer.from(
        `${viewer.slice(0, at)}<script type="application/json" id="${THREAD_SNAPSHOT_SCRIPT_ID}">${document}</script>${viewer.slice(at + SLOT.length)}`,
      );
    }).pipe(
      Effect.tapError((cause) => Effect.logWarning("Snapshot could not be read.", { cause })),
      Effect.orElseSucceed(() => null),
    );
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
