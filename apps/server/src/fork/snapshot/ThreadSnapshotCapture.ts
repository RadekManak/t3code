import { GuestShareId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  THREAD_SNAPSHOT_FORMAT,
  ThreadSnapshotDocument,
  ThreadSnapshotError,
  type ThreadSnapshotAsset,
  type ThreadSnapshotFile,
} from "@t3tools/contracts/threadSnapshot";
import { type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { markdownDestinationHostPath } from "@t3tools/shared/markdownLinks";
import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import { htmlRenderFromToolItem } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  resolveAttachmentPath,
  resolveAttachmentPathById,
  threadHtmlRenderAttachmentIds,
} from "../../attachmentStore.ts";
import { guestHostImageType, matchesImageSignature } from "../../guest/guestAttachments.ts";
import { guestThreadModel } from "../../guest/guestView.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { buildBoundedThreadProjection } from "../../orchestration-v2/threadHistoryPaging.ts";
import { boundedSnapshotResponseFields } from "../../orchestration-v2/ThreadStream.ts";
import {
  projectThreadProjectionForWire,
  projectTurnItemForDetail,
} from "../../orchestration-v2/WireProjection.ts";
import type { SnapshotJson } from "@t3tools/shared/fork/threadSnapshot";

const SNAPSHOT_ROW_LIMIT = 600;
const SNAPSHOT_USER_TURN_LIMIT = 20;
const MAX_ASSET_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_ASSET_BYTES = 40 * 1024 * 1024;
const MAX_RENDER_BYTES = 5 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_FILE_BYTES = 2 * 1024 * 1024;
/** Text without either form shows no image, so its Markdown need not be parsed. */
const MAY_SHOW_IMAGE = /!\[|<img/i;

const encodeDocument = Schema.encodeSync(Schema.toCodecJson(ThreadSnapshotDocument));

type JsonRecord = { readonly [key: string]: SnapshotJson };

const isRecord = (value: SnapshotJson | undefined): value is JsonRecord =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Every file a file-change item in the document names, absolute and without repeats. */
function referencedFilePaths(
  document: SnapshotJson,
  resolve: (path: string) => string,
): ReadonlyArray<string> {
  const found = new Set<string>();
  const walk = (node: SnapshotJson) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (isRecord(node)) {
      if (node.type === "file_change") {
        if (typeof node.fileName === "string") found.add(resolve(node.fileName));
        if (Array.isArray(node.changes)) {
          for (const change of node.changes) {
            if (isRecord(change) && typeof change.path === "string")
              found.add(resolve(change.path));
          }
        }
      }
      Object.values(node).forEach(walk);
    }
  };
  walk(document);
  return [...found];
}

export type OpenedThread = {
  readonly thread: OrchestrationV2AppThread;
  /** Directories the thread worked in, longest first. */
  readonly workspaceRoots: ReadonlyArray<string>;
  /**
   * The thread's own stored items, which hold nearly all the text a capture will. Empty when
   * they could not be read together; `capture` then reads each row's own.
   */
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
};

export type CaptureOptions = {
  readonly includeToolOutput: boolean;
  readonly includeFiles: ReadonlyArray<string>;
  readonly attachmentsDir: string;
  /** Names the thread's model as the server's providers list it. */
  readonly providers: Parameters<typeof guestThreadModel>[1];
};

export type CapturedThread = {
  /** The whole thread as the guest protocol records it, before shaping and redaction. */
  readonly document: SnapshotJson;
  /** Files the thread's changes name that exist as regular files, with their size on disk. */
  readonly candidateFiles: ReadonlyArray<{ readonly path: string; readonly sizeBytes: number }>;
};

export class ThreadSnapshotCapture extends Context.Service<
  ThreadSnapshotCapture,
  {
    /** The quick first read, so its text can be scanned while `capture` reads the rest. */
    readonly open: (threadId: ThreadId) => Effect.Effect<OpenedThread, ThreadSnapshotError>;
    /**
     * Reads the whole thread: the opening window, then every history page behind it, with the
     * detail, output, attachments and images its rows can show. `includeFiles` are read from
     * disk, but only paths the thread's changes name.
     */
    readonly capture: (
      opened: OpenedThread,
      options: CaptureOptions,
    ) => Effect.Effect<CapturedThread, ThreadSnapshotError>;
  }
>()("t3/fork/snapshot/ThreadSnapshotCapture") {}

const dataUri = (mimeType: string, bytes: Uint8Array) =>
  `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`;

const make = Effect.gen(function* () {
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const unavailable = new ThreadSnapshotError({ reason: "thread_unavailable" });
  const failed = new ThreadSnapshotError({ reason: "capture_failed" });

  /** A regular file's bytes up to `limit`, or null when it is missing, not a file, or longer. */
  const readBytes = Effect.fn("ThreadSnapshotCapture.readBytes")(
    function* (file: string, limit: number) {
      const info = yield* fs.stat(file);
      if (info.type !== "File" || Number(info.size) > limit) return null;
      return yield* fs.readFile(file);
    },
    Effect.orElseSucceed(() => null),
  );

  const readItems = Effect.fn("ThreadSnapshotCapture.readItems")(
    function* (threadId: ThreadId) {
      return (yield* threads.getThreadRecords(threadId, ["turnItems"])).turnItems;
    },
    Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2TurnItem> => []),
  );

  const open = Effect.fn("ThreadSnapshotCapture.open")(function* (threadId: ThreadId) {
    const { thread } = yield* threads
      .getThreadRecords(threadId, [])
      .pipe(Effect.mapError(() => unavailable));
    if (thread.deletedAt !== null) return yield* unavailable;
    const project = yield* projects.get(thread.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const workspaceRoots = [thread.worktreePath, project?.workspaceRoot]
      .filter((root): root is string => typeof root === "string" && root.length > 1)
      .toSorted((a, b) => b.length - a.length);
    return { thread, workspaceRoots, items: yield* readItems(thread.id) } satisfies OpenedThread;
  });

  const capture = Effect.fn("ThreadSnapshotCapture.capture")(function* (
    { thread, workspaceRoots, items: ownItems }: OpenedThread,
    options: CaptureOptions,
  ) {
    const { attachmentsDir } = options;
    const window = yield* threads
      .getThreadSnapshotWindow(thread.id, {
        rowLimit: SNAPSHOT_ROW_LIMIT,
        userTurnLimit: SNAPSHOT_USER_TURN_LIMIT,
      })
      .pipe(Effect.mapError(() => failed));
    // The guest's opening, with no guest: the view names a snapshot, not a share.
    const view = {
      shareId: GuestShareId.make("snapshot"),
      title: thread.title,
      guestName: "Reader",
      expiresAt: "2099-01-01T00:00:00.000Z",
      messages: [],
      model: guestThreadModel(thread.modelSelection, options.providers),
    };
    const bounded = buildBoundedThreadProjection({
      snapshotSequence: window.snapshotSequence,
      projection: projectThreadProjectionForWire(window.projection),
    });
    const opening = {
      kind: "snapshot" as const,
      snapshotSequence: window.snapshotSequence,
      ...boundedSnapshotResponseFields({
        bounded,
        compactTurnItems: false,
        dedupeBodies: false,
        compactIds: false,
      }),
    };

    // Walk the cursor chain to its end, so the whole thread is in the file.
    const history: Array<{ cursor: string; page: OrchestrationV2ThreadHistoryPage }> = [];
    const seen = new Set<string>();
    let cursor = opening.hasMoreHistory ? opening.historyCursor : null;
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor);
      const page = yield* threads
        .getThreadHistoryPage(thread.id, cursor)
        .pipe(Effect.mapError(() => failed));
      history.push({ cursor, page });
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }

    const rows = [
      ...opening.projection.visibleTurnItems,
      ...history.flatMap(({ page }) => page.items),
    ];
    const items: Record<string, { item: unknown }> = {};
    const commandOutputs: Record<
      string,
      Array<{ kind: "replace"; text: string; truncated: boolean; running: boolean }>
    > = {};
    const renders: Record<string, { title: string; html: string }> = {};
    const attachments: Record<string, ThreadSnapshotAsset> = {};
    const media: Record<string, ThreadSnapshotAsset> = {};
    let assetBytes = 0;
    const takeAsset = (bytes: Uint8Array | null) => {
      if (bytes === null || assetBytes + bytes.length > MAX_TOTAL_ASSET_BYTES) return false;
      assetBytes += bytes.length;
      return true;
    };

    // A fork also shows its source's items, so its rows can come from more than one thread.
    const sources = new Set(rows.map(({ item }) => item.threadId));
    sources.delete(thread.id);
    const sourceItems = yield* Effect.forEach(sources, readItems);
    const storedItems = new Map([ownItems, ...sourceItems].flat().map((item) => [item.id, item]));
    const storedItem = (row: OrchestrationV2TurnItem) => {
      const stored = storedItems.get(row.id);
      // Only the single read fills in the command an older notification left out.
      return stored === undefined || stored.type === "notification"
        ? threads
            .getTurnItem({ threadId: row.threadId, itemId: row.id })
            .pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(stored);
    };

    for (const { item: wireItem } of rows) {
      if (wireItem.type !== "user_message" && wireItem.type !== "assistant_message") {
        // Rows load their own detail when expanded; the stored item is what the detail route sends.
        const stored = yield* storedItem(wireItem);
        if (stored !== null) items[wireItem.id] = { item: projectTurnItemForDetail(stored) };
        if (options.includeToolOutput) {
          if (stored?.type === "command_execution") {
            commandOutputs[wireItem.id] = [
              { kind: "replace", text: stored.output ?? "", truncated: false, running: false },
            ];
          }
          const reference =
            wireItem.type === "dynamic_tool" ? htmlRenderFromToolItem(wireItem) : undefined;
          const [attachmentId] =
            wireItem.type === "dynamic_tool"
              ? threadHtmlRenderAttachmentIds(wireItem.threadId, [wireItem])
              : [];
          const file =
            attachmentId === undefined
              ? null
              : resolveAttachmentPathById({ attachmentsDir, attachmentId });
          if (reference !== undefined && file !== null) {
            const bytes = yield* readBytes(file, MAX_RENDER_BYTES);
            if (bytes !== null) {
              renders[wireItem.id] = {
                title: reference.title,
                html: new TextDecoder().decode(bytes),
              };
            }
          }
        }
      }
      if (wireItem.type === "user_message") {
        for (const attachment of wireItem.attachments as ReadonlyArray<ChatAttachment>) {
          const file = resolveAttachmentPath({ attachmentsDir, attachment });
          const bytes = file === null ? null : yield* readBytes(file, MAX_ASSET_BYTES);
          if (bytes !== null && takeAsset(bytes)) {
            attachments[attachment.id] = {
              name: attachment.name,
              mimeType: attachment.mimeType,
              dataUri: dataUri(attachment.mimeType, bytes),
            };
          }
        }
      }
      if (wireItem.type === "assistant_message" && MAY_SHOW_IMAGE.test(wireItem.text)) {
        // The guest's rule for host images: only those the reply itself shows, and only when the
        // bytes are the image the name says.
        for (const src of chatMarkdownImageSources(wireItem.text)) {
          const hostPath = markdownDestinationHostPath(src);
          const mimeType = hostPath === null ? null : guestHostImageType(hostPath);
          if (hostPath === null || mimeType === null || media[hostPath] !== undefined) continue;
          const bytes = yield* readBytes(hostPath, MAX_ASSET_BYTES);
          if (
            bytes !== null &&
            matchesImageSignature(mimeType, bytes.subarray(0, 12)) &&
            takeAsset(bytes)
          ) {
            media[hostPath] = {
              name: path.basename(hostPath) || "image",
              mimeType,
              dataUri: dataUri(mimeType, bytes),
            };
          }
        }
      }
    }

    const base = workspaceRoots[0];
    const resolvePath = (name: string) =>
      path.isAbsolute(name) || base === undefined ? name : path.join(base, name);

    const encoded = encodeDocument({
      format: THREAD_SNAPSHOT_FORMAT,
      version: 1,
      capturedAt: DateTime.formatIso(yield* DateTime.now),
      stream: [
        { type: "view", view },
        { type: "thread", item: opening },
      ],
      history,
      items,
      commandOutputs,
      renders,
      attachments,
      media,
      files: {},
    } as never) as { readonly [key: string]: SnapshotJson };

    const referenced = referencedFilePaths(encoded, resolvePath);
    const candidateFiles: Array<{ path: string; sizeBytes: number }> = [];
    for (const file of referenced) {
      const info = yield* fs.stat(file).pipe(Effect.option);
      if (Option.isSome(info) && info.value.type === "File") {
        candidateFiles.push({ path: file, sizeBytes: Number(info.value.size) });
      }
    }

    const files: Record<string, ThreadSnapshotFile> = {};
    let fileBytes = 0;
    for (const requested of options.includeFiles) {
      const candidate = candidateFiles.find((entry) => entry.path === requested);
      if (candidate === undefined) {
        return yield* new ThreadSnapshotError({ reason: "invalid_selection" });
      }
      const room = Math.min(MAX_FILE_BYTES, MAX_TOTAL_FILE_BYTES - fileBytes);
      if (room <= 0) continue;
      // Only the bytes that fit are read, however large the file has grown.
      const kept = yield* fs.open(requested, { flag: "r" }).pipe(
        Effect.flatMap((file) => file.readAlloc(room)),
        Effect.scoped,
        Effect.map(Option.getOrElse(() => new Uint8Array(0))),
        Effect.orElseSucceed(() => null),
      );
      if (kept === null || kept.includes(0)) continue;
      fileBytes += kept.length;
      files[requested] = {
        text: new TextDecoder().decode(kept),
        truncated: kept.length < candidate.sizeBytes,
      };
    }

    return {
      document: { ...encoded, files },
      candidateFiles,
    } satisfies CapturedThread;
  });

  return ThreadSnapshotCapture.of({ open, capture });
});

export const layer = Layer.effect(ThreadSnapshotCapture, make);
