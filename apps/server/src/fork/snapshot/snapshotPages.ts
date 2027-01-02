// oxlint-disable effecttsgo/node-builtin-import -- synchronous sha256 of the viewer build, which keys files on disk.
import * as NodeCrypto from "node:crypto";

import { THREAD_SNAPSHOT_SCRIPT_ID } from "@t3tools/contracts/threadSnapshot";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { pathlessCause } from "./ThreadSnapshotStore.ts";

/**
 * What thread and guide snapshots share: the one viewer build both open in, the document slot in
 * it, and the drafts held between preparing and publishing.
 */

const VIEWER_FILE = "snapshot-viewer.html";
const SLOT = "<!--T3_SNAPSHOT_SLOT-->";

export interface SnapshotViewer {
  readonly hash: string;
  readonly html: Uint8Array;
}

/** Reads this build's viewer: one HTML file with a slot for the document, beside the web app. */
export const makeViewerReader = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  /** Null when there is no viewer build, or one without exactly one slot. */
  return Effect.gen(function* () {
    // Dev serves the app from Vite, so there may be a viewer build without an index.html beside it.
    const staticDir =
      config.staticDir ??
      (yield* ServerConfig.resolveStaticDir().pipe(Effect.provideContext(services))) ??
      path.resolve(import.meta.dirname, "../../../../web/dist");
    const html = yield* fs.readFile(path.join(staticDir, VIEWER_FILE)).pipe(
      Effect.tapError((cause) => Effect.logWarning("No snapshot viewer build.", { cause })),
      Effect.orElseSucceed(() => null),
    );
    if (html === null) return null;
    const text = new TextDecoder().decode(html);
    const at = text.indexOf(SLOT);
    if (at < 0 || text.indexOf(SLOT, at + 1) >= 0) return null;
    return {
      hash: NodeCrypto.createHash("sha256").update(html).digest("hex"),
      html,
    } satisfies SnapshotViewer;
  });
});

/** JSON that cannot close the script element it sits in, or open a comment there. */
export const scriptJson = (document: unknown) =>
  JSON.stringify(document).replaceAll("<", "\\u003c");

/** Joins a stored viewer with a stored document; null when either is unreadable. */
export const makePageReader = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return (files: { readonly document: string; readonly viewer: string }) =>
    Effect.gen(function* () {
      const viewer = Buffer.from(yield* fs.readFile(files.viewer));
      const document = yield* fs.readFile(files.document);
      const at = viewer.indexOf(SLOT);
      if (at < 0) return null;
      return Buffer.concat([
        viewer.subarray(0, at),
        Buffer.from(`<script type="application/json" id="${THREAD_SNAPSHOT_SCRIPT_ID}">`),
        document,
        Buffer.from("</script>"),
        viewer.subarray(at + SLOT.length),
      ]);
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("Snapshot could not be read.", pathlessCause(cause)),
      ),
      Effect.orElseSucceed(() => null),
    );
});

const DRAFT_TTL_MS = 15 * 60 * 1000;
const MAX_DRAFTS = 16;

/** Drafts held in memory until published or expired; the oldest goes when the shelf is full. */
export function makeDraftShelf<D>() {
  const drafts = new Map<string, { readonly draft: D; readonly expiresAt: number }>();
  const dropExpired = (now: number) => {
    for (const [id, entry] of drafts) {
      if (entry.expiresAt <= now) drafts.delete(id);
    }
  };
  return {
    /** Shelves a draft and returns when it expires. */
    put: (id: string, draft: D, now: number) => {
      dropExpired(now);
      if (drafts.size >= MAX_DRAFTS) {
        const oldest = drafts.keys().next();
        if (!oldest.done) drafts.delete(oldest.value);
      }
      const expiresAt = now + DRAFT_TTL_MS;
      drafts.set(id, { draft, expiresAt });
      return expiresAt;
    },
    get: (id: string, now: number) => {
      dropExpired(now);
      return drafts.get(id)?.draft;
    },
    remove: (id: string) => {
      drafts.delete(id);
    },
  };
}
