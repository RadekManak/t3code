import {
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { GuideSnapshotError, GuideSnapshotPullRequestKey } from "@t3tools/contracts/guideSnapshot";
import { ThreadSnapshotError, ThreadSnapshotOptions } from "@t3tools/contracts/threadSnapshot";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";

/**
 * Published snapshots live in the fork's own folder, not the server's database, one folder per
 * kind. Each one keeps its document and names the viewer build that made it; a viewer is kept
 * once per folder, by the hash of its bytes, and joined with the document when served. A
 * snapshot always opens in the viewer that previewed it, however the server updates.
 */
export const SnapshotMeta = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  createdAt: IsoDateTime,
  options: ThreadSnapshotOptions,
  /** Bytes of the document alone; the viewer is shared. */
  sizeBytes: NonNegativeInt,
  viewer: TrimmedNonEmptyString,
});
export type SnapshotMeta = typeof SnapshotMeta.Type;

export const GuideSnapshotMeta = Schema.Struct({
  pullRequest: GuideSnapshotPullRequestKey,
  title: Schema.String,
  headSha: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  sizeBytes: NonNegativeInt,
  viewer: TrimmedNonEmptyString,
});
export type GuideSnapshotMeta = typeof GuideSnapshotMeta.Type;

interface StoredMeta {
  readonly createdAt: string;
  readonly viewer: string;
}

// 20 random bytes: 160 bits, 27 characters. The shape is checked before a code is used as a name.
const CODE_BYTES = 20;
const CODE_PATTERN = /^[A-Za-z0-9_-]{27}$/;
const VIEWER_PATTERN = /^[0-9a-f]{64}$/;
const DOCUMENT_FILE = "document.json";
const META_FILE = "meta.json";
const VIEWERS = "viewers";

const isSnapshotCode = (value: string) => CODE_PATTERN.test(value);

interface SnapshotStore<M, E> {
  readonly write: (input: {
    readonly document: Uint8Array;
    readonly viewer: { readonly hash: string; readonly html: Uint8Array };
    readonly meta: M;
  }) => Effect.Effect<string, E>;
  /** The snapshot's document and viewer files, or null for a code unknown or revoked. */
  readonly files: (
    code: string,
  ) => Effect.Effect<{ readonly document: string; readonly viewer: string } | null>;
  readonly list: Effect.Effect<ReadonlyArray<{ readonly code: string; readonly meta: M }>>;
  /** True when a snapshot was deleted. */
  readonly remove: (code: string) => Effect.Effect<boolean, E>;
}

export class ThreadSnapshotStore extends Context.Service<
  ThreadSnapshotStore,
  SnapshotStore<SnapshotMeta, ThreadSnapshotError>
>()("t3/fork/snapshot/ThreadSnapshotStore") {}

export class GuideSnapshotStore extends Context.Service<
  GuideSnapshotStore,
  SnapshotStore<GuideSnapshotMeta, GuideSnapshotError>
>()("t3/fork/snapshot/ThreadSnapshotStore/GuideSnapshotStore") {}

/** A filesystem error's kind without its message, which names the code-bearing path. */
export const pathlessCause = (cause: unknown) =>
  typeof cause === "object" && cause !== null
    ? {
        tag: "_tag" in cause ? String(cause._tag) : undefined,
        reason: "reason" in cause ? String(cause.reason) : undefined,
      }
    : { tag: typeof cause };

const make = Effect.fn("SnapshotStore.make")(function* <M extends StoredMeta, E>(
  folder: string,
  metaSchema: Schema.Codec<M, unknown>,
  storeFailed: E,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const random = yield* SecureRandom.SecureRandom;
  const root = path.join(config.baseDir, "fork", path.basename(config.stateDir), folder);
  const viewers = path.join(root, VIEWERS);
  const decodeMeta = Schema.decodeUnknownOption(Schema.fromJsonString(metaSchema));
  const encodeMeta = Schema.encodeEffect(Schema.fromJsonString(metaSchema));

  const directoryOf = (code: string) => path.join(root, code);
  const viewerFile = (hash: string) => path.join(viewers, `${hash}.html`);

  const storing = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
    effect.pipe(
      Effect.tapError((cause) => Effect.logWarning(message, pathlessCause(cause))),
      Effect.mapError(() => storeFailed),
    );

  /** Written where nothing reads it, then renamed in: a file or directory is whole or absent. */
  const writeViewer = Effect.fn("SnapshotStore.writeViewer")(function* (viewer: {
    readonly hash: string;
    readonly html: Uint8Array;
  }) {
    const target = viewerFile(viewer.hash);
    if (yield* fs.exists(target)) return;
    yield* fs.makeDirectory(viewers, { recursive: true, mode: 0o700 });
    const staging = yield* fs.makeTempDirectory({ directory: root, prefix: ".incoming-" });
    const file = path.join(staging, "viewer.html");
    yield* fs.writeFile(file, viewer.html, { mode: 0o600 });
    yield* fs.rename(file, target);
    yield* fs.remove(staging, { recursive: true, force: true });
  });

  const write = Effect.fn("SnapshotStore.write")(function* (input: {
    readonly document: Uint8Array;
    readonly viewer: { readonly hash: string; readonly html: Uint8Array };
    readonly meta: M;
  }) {
    const code = Buffer.from(yield* random.randomBytes(CODE_BYTES)).toString("base64url");
    yield* storing(
      Effect.gen(function* () {
        yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
        yield* writeViewer(input.viewer);
        const staging = yield* fs.makeTempDirectory({ directory: root, prefix: ".incoming-" });
        yield* Effect.gen(function* () {
          yield* fs.writeFile(path.join(staging, DOCUMENT_FILE), input.document, { mode: 0o600 });
          yield* fs.writeFileString(path.join(staging, META_FILE), yield* encodeMeta(input.meta), {
            mode: 0o600,
          });
          yield* fs.rename(staging, directoryOf(code));
        }).pipe(
          Effect.tapError(() =>
            fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
      }),
      "Snapshot could not be stored.",
    );
    return code;
  });

  const meta = (code: string) =>
    isSnapshotCode(code)
      ? fs.readFileString(path.join(directoryOf(code), META_FILE)).pipe(
          Effect.map((text) => decodeMeta(text)),
          Effect.map((decoded) => (decoded._tag === "Some" ? decoded.value : null)),
          Effect.orElseSucceed(() => null),
        )
      : Effect.succeed(null);

  const files = (code: string) =>
    meta(code).pipe(
      Effect.map((found) =>
        found === null || !VIEWER_PATTERN.test(found.viewer)
          ? null
          : {
              document: path.join(directoryOf(code), DOCUMENT_FILE),
              viewer: viewerFile(found.viewer),
            },
      ),
    );

  const list = Effect.gen(function* () {
    const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
    const found: Array<{ code: string; meta: M }> = [];
    for (const name of names) {
      const entry = yield* meta(name);
      if (entry !== null) found.push({ code: name, meta: entry });
    }
    return found.toSorted((a, b) => b.meta.createdAt.localeCompare(a.meta.createdAt));
  });

  const remove = Effect.fn("SnapshotStore.remove")(function* (code: string) {
    const removed = yield* meta(code);
    if (removed === null) return false;
    yield* storing(
      fs.remove(directoryOf(code), { recursive: true, force: true }),
      "Snapshot could not be deleted.",
    );
    // A viewer goes with the last snapshot that opens in it.
    const remaining = yield* list;
    if (!remaining.some(({ meta: other }) => other.viewer === removed.viewer)) {
      yield* fs.remove(viewerFile(removed.viewer), { force: true }).pipe(Effect.ignore);
    }
    return true;
  });

  return { write, files, list, remove } satisfies SnapshotStore<M, E>;
});

export const layer = Layer.effect(
  ThreadSnapshotStore,
  make("snapshots", SnapshotMeta, new ThreadSnapshotError({ reason: "store_failed" })),
);

/** Guide links keep a folder of their own beside the thread snapshots'. */
export const layerGuides = Layer.effect(
  GuideSnapshotStore,
  make("guide-snapshots", GuideSnapshotMeta, new GuideSnapshotError({ reason: "store_failed" })),
);
