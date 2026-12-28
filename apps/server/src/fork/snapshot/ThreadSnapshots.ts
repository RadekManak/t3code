import {
  THREAD_SNAPSHOT_ROUTE_PREFIX,
  ThreadSnapshotError,
  type ThreadSnapshotDraft,
  type ThreadSnapshotFinding,
  type ThreadSnapshotOptions,
  type ThreadSnapshotPrepareInput,
  type ThreadSnapshotPublished,
  type ThreadSnapshotPublishInput,
  type ThreadSnapshotRevoked,
} from "@t3tools/contracts/threadSnapshot";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as GitleaksBinary from "./GitleaksBinary.ts";
import * as SnapshotWorker from "./SnapshotWorker.ts";
import * as ThreadSnapshotStore from "./ThreadSnapshotStore.ts";
import { makeDraftShelf, makePageReader, makeViewerReader } from "./snapshotPages.ts";

/** Prepared and not yet published. */
interface Draft {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly includeToolOutput: boolean;
  readonly includeFiles: ReadonlyArray<string>;
  readonly findings: ReadonlyArray<ThreadSnapshotFinding>;
  /** The marked capture as the worker wrote it, kept as bytes: only the worker reads it. */
  readonly draft: Uint8Array;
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

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const gitleaks = yield* GitleaksBinary.GitleaksBinary;
  const worker = yield* SnapshotWorker.SnapshotWorker;
  const store = yield* ThreadSnapshotStore.ThreadSnapshotStore;
  const readViewer = yield* makeViewerReader;
  const readPage = yield* makePageReader;
  const random = yield* SecureRandom.SecureRandom;
  const drafts = makeDraftShelf<Draft>();

  const prepare = Effect.fn("ThreadSnapshots.prepare")(function* (
    input: ThreadSnapshotPrepareInput,
  ) {
    const { summary, sent, draft } = yield* worker.prepare({
      threadId: input.threadId,
      includeToolOutput: input.includeToolOutput,
      includeFiles: input.includeFiles,
      dbPath: config.dbPath,
      attachmentsDir: config.attachmentsDir,
      providers: yield* providers.getProviders,
      gitleaks: yield* gitleaks.find,
    });
    const now = yield* Clock.currentTimeMillis;
    const draftId = Buffer.from(yield* random.randomBytes(16)).toString("base64url");
    const expiresAt = drafts.put(
      draftId,
      {
        threadId: input.threadId,
        title: summary.title,
        includeToolOutput: input.includeToolOutput,
        includeFiles: input.includeFiles,
        findings: summary.findings,
        draft,
      },
      now,
    );
    return {
      status: "draft",
      draftId,
      threadId: input.threadId,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAt)),
      findings: summary.findings,
      variants: summary.variants,
      document: sent,
      assetBytes: summary.assetBytes,
      candidateFiles: summary.candidateFiles,
      credentialScan: summary.credentialScan,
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

    const options: ThreadSnapshotOptions = {
      includeToolOutput: draft.includeToolOutput,
      includeReasoning: input.includeReasoning,
      includePlans: input.includePlans,
      includeFiles: draft.includeFiles,
      excludeRunIds: input.excludeRunIds,
    };
    const document = yield* worker.publish({ options, unmaskIds: input.unmaskIds }, draft.draft);
    const viewer = yield* readViewer;
    if (viewer === null) return yield* new ThreadSnapshotError({ reason: "viewer_unavailable" });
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

/** The service with the store, scanner and worker it uses. */
export const layerLive = layer.pipe(
  Layer.provide(
    Layer.mergeAll(ThreadSnapshotStore.layer, GitleaksBinary.layer, SnapshotWorker.layer),
  ),
);
