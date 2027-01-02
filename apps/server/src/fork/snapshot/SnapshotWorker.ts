import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerProviderModel } from "@t3tools/contracts/server";
import {
  ThreadSnapshotDraft,
  ThreadSnapshotError,
  ThreadSnapshotOptions,
} from "@t3tools/contracts/threadSnapshot";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProcessRunner from "../../processRunner.ts";

/** Dispatched in `binMain.ts`. */
const COMMAND = "__thread-snapshot";
const TIMEOUT = "5 minutes";
const LOG_TAIL_CHARS = 2000;

/** What the server and the child leave for each other in the folder the child is started on. */
export const WORKER_FILES = {
  request: "request.json",
  reply: "reply.json",
  /** The marked document whole, with its variants. Only the server keeps it. */
  draft: "draft.json",
  /** The same document as the review sheet gets it. */
  sent: "sent.json",
  /** The document a published page carries. */
  published: "published.json",
} as const;

const PrepareRequest = Schema.Struct({
  kind: Schema.Literal("prepare"),
  threadId: ThreadId,
  includeToolOutput: Schema.Boolean,
  includeFiles: Schema.Array(Schema.String),
  dbPath: Schema.String,
  attachmentsDir: Schema.String,
  providers: Schema.Array(
    Schema.Struct({
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      models: Schema.Array(ServerProviderModel),
    }),
  ),
  /** The command that runs gitleaks, or null when there is none. */
  gitleaks: Schema.NullOr(Schema.String),
});
export type PrepareRequest = typeof PrepareRequest.Type;

const PublishRequest = Schema.Struct({
  kind: Schema.Literal("publish"),
  options: ThreadSnapshotOptions,
  unmaskIds: Schema.Array(Schema.String),
});
export type PublishRequest = typeof PublishRequest.Type;

export const WorkerRequest = Schema.fromJsonString(Schema.Union([PrepareRequest, PublishRequest]));

const DraftSummary = Schema.Struct({
  title: Schema.String,
  findings: ThreadSnapshotDraft.fields.findings,
  variants: ThreadSnapshotDraft.fields.variants,
  assetBytes: ThreadSnapshotDraft.fields.assetBytes,
  candidateFiles: ThreadSnapshotDraft.fields.candidateFiles,
  credentialScan: ThreadSnapshotDraft.fields.credentialScan,
});
export type DraftSummary = typeof DraftSummary.Type;

export const WorkerReply = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("prepared"), summary: DraftSummary }),
    Schema.Struct({ status: Schema.Literal("published") }),
    Schema.Struct({
      status: Schema.Literal("failed"),
      reason: ThreadSnapshotError.fields.reason,
    }),
  ]),
);

export type PreparedDraft = {
  readonly summary: DraftSummary;
  readonly sent: string;
  readonly draft: Uint8Array;
};

/**
 * Reading, scanning and rewriting a long thread keeps a core busy for seconds, which would stall
 * every other client of the server. A child process does it, and the server only passes bytes.
 */
export class SnapshotWorker extends Context.Service<
  SnapshotWorker,
  {
    readonly prepare: (
      request: Omit<PrepareRequest, "kind">,
    ) => Effect.Effect<PreparedDraft, ThreadSnapshotError>;
    /** Turns a prepared `draft` into the document a page carries. */
    readonly publish: (
      request: Omit<PublishRequest, "kind">,
      draft: Uint8Array,
    ) => Effect.Effect<Uint8Array, ThreadSnapshotError>;
  }
>()("t3/fork/snapshot/SnapshotWorker") {}

class SnapshotWorkerExitError extends Schema.TaggedError<SnapshotWorkerExitError>()(
  "SnapshotWorkerExitError",
  { code: Schema.NullOr(Schema.Number), output: Schema.String },
) {
  override get message(): string {
    return `The thread snapshot worker exited with code ${this.code}`;
  }
}

const encodeRequest = Schema.encodeEffect(WorkerRequest);
const decodeReply = Schema.decodeUnknownEffect(WorkerReply);
const isSnapshotError = Schema.is(ThreadSnapshotError);

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const executable = yield* HostProcess.ExecutablePath;
  const isExecutable = yield* HostProcess.IsExecutable;
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = yield* path
    .fromFileUrl(
      new URL(import.meta.url.endsWith(".ts") ? "../../bin.ts" : "./bin.mjs", import.meta.url),
    )
    .pipe(Effect.orDie);
  // Each child holds a whole thread several times over, so only two run at once.
  const lock = yield* Semaphore.make(2);

  const run = Effect.fn("SnapshotWorker.run")(function* (
    directory: string,
    request: PrepareRequest | PublishRequest,
  ) {
    yield* fs.writeFileString(
      path.join(directory, WORKER_FILES.request),
      yield* encodeRequest(request),
    );
    const { code, stdout, stderr } = yield* runner.run({
      command: executable,
      args: [...(isExecutable ? [] : [entry]), COMMAND, directory],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      timeout: TIMEOUT,
      outputMode: "truncate",
    });
    if (code !== 0) {
      return yield* new SnapshotWorkerExitError({
        code,
        output: `${stdout}${stderr}`.trim().slice(-LOG_TAIL_CHARS),
      });
    }
    // The child logs to stdout only what the server should hear about.
    if (stdout.trim() !== "") {
      yield* Effect.logWarning("Thread snapshot worker reported a problem.", {
        output: stdout.trim().slice(-LOG_TAIL_CHARS),
      });
    }
    const reply = yield* decodeReply(
      yield* fs.readFileString(path.join(directory, WORKER_FILES.reply)),
    );
    if (reply.status === "failed") return yield* new ThreadSnapshotError({ reason: reply.reason });
    return reply;
  });

  /** The folder holds the thread unredacted, so it goes however the child ends. */
  const inDirectory = <A, E>(use: (directory: string) => Effect.Effect<A, E>) =>
    fs.makeTempDirectoryScoped({ prefix: "t3-thread-snapshot-" }).pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.tapError((cause) =>
        isSnapshotError(cause)
          ? Effect.void
          : Effect.logWarning("Thread snapshot worker failed.", { cause }),
      ),
      Effect.mapError((error) =>
        isSnapshotError(error) ? error : new ThreadSnapshotError({ reason: "capture_failed" }),
      ),
      lock.withPermits(1),
    );

  return SnapshotWorker.of({
    prepare: Effect.fn("SnapshotWorker.prepare")((request) =>
      inDirectory(
        Effect.fnUntraced(function* (directory) {
          const reply = yield* run(directory, { kind: "prepare", ...request });
          if (reply.status !== "prepared") {
            return yield* new ThreadSnapshotError({ reason: "capture_failed" });
          }
          return {
            summary: reply.summary,
            sent: yield* fs.readFileString(path.join(directory, WORKER_FILES.sent)),
            draft: yield* fs.readFile(path.join(directory, WORKER_FILES.draft)),
          };
        }),
      ),
    ),
    publish: Effect.fn("SnapshotWorker.publish")((request, draft) =>
      inDirectory(
        Effect.fnUntraced(function* (directory) {
          yield* fs.writeFile(path.join(directory, WORKER_FILES.draft), draft);
          yield* run(directory, { kind: "publish", ...request });
          return yield* fs.readFile(path.join(directory, WORKER_FILES.published));
        }),
      ),
    ),
  });
});

export const layer = Layer.effect(SnapshotWorker, make).pipe(Layer.provide(ProcessRunner.layer));
