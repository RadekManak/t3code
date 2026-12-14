import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { GuestStreamEvent } from "../guestStream.ts";
import {
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2ThreadHistoryPage,
} from "../orchestrationV2.ts";

/**
 * A thread captured as a recording of the guest protocol, so one static page can replay it with
 * no server: `stream`, `history`, `items` and `commandOutputs` reuse the schemas of the
 * `/api/guest/*` responses the guest page would have fetched.
 */
export const THREAD_SNAPSHOT_FORMAT = "t3-thread-snapshot";
export const THREAD_SNAPSHOT_SCRIPT_ID = "t3-snapshot";

/** The server serves a published snapshot here; the code is the only credential. */
export const THREAD_SNAPSHOT_ROUTE_PREFIX = "/s";

/**
 * What a snapshot page may do: run its own script and style and show the images inside it, and
 * nothing else; no request leaves it. The server sends it as a header and the file carries it as
 * a `<meta>`, so a copy opened from disk is held to it too.
 */
export const THREAD_SNAPSHOT_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "worker-src blob:",
  "connect-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** A file's bytes inline, as `data:<mime>;base64,<bytes>`. */
export const ThreadSnapshotDataUri = Schema.String.check(Schema.isPattern(/^data:[^,]*,/));

export const ThreadSnapshotAsset = Schema.Struct({
  name: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  dataUri: ThreadSnapshotDataUri,
});
export type ThreadSnapshotAsset = typeof ThreadSnapshotAsset.Type;

export const ThreadSnapshotHtmlRender = Schema.Struct({
  title: Schema.String,
  /** The document `/api/guest/render` serves; the viewer frames it sandboxed. */
  html: Schema.String,
});
export type ThreadSnapshotHtmlRender = typeof ThreadSnapshotHtmlRender.Type;

/** The text of a file the owner chose to include, as it was on disk at capture time. */
export const ThreadSnapshotFile = Schema.Struct({
  text: Schema.String,
  /** The file was longer than the capture cap; `text` is its start. */
  truncated: Schema.Boolean,
});
export type ThreadSnapshotFile = typeof ThreadSnapshotFile.Type;

export const ThreadSnapshotDocument = Schema.Struct({
  format: Schema.Literal(THREAD_SNAPSHOT_FORMAT),
  version: Schema.Literal(1),
  capturedAt: IsoDateTime,
  /**
   * The stream a guest sees on connect: a `view` event, then a `thread` snapshot event. A
   * recording holds no live events; `ended` is implied.
   */
  stream: Schema.Array(GuestStreamEvent),
  /**
   * Every history page the opening snapshot's cursor chain reaches, newest page first, each with
   * the cursor it was fetched from. With them the whole thread is present, not the bounded window.
   */
  history: Schema.Array(
    Schema.Struct({ cursor: TrimmedNonEmptyString, page: OrchestrationV2ThreadHistoryPage }),
  ),
  /** Detail of each item an expanded row can load, by turn item id. */
  items: Schema.Record(Schema.String, OrchestrationV2GetTurnItemResult),
  /** The frames of each command's output, by turn item id; the last one is settled. */
  commandOutputs: Schema.Record(Schema.String, Schema.Array(OrchestrationV2CommandOutputFrame)),
  /** HTML renders by turn item id. */
  renders: Schema.Record(Schema.String, ThreadSnapshotHtmlRender),
  /** Message attachments (images and files) by attachment id. */
  attachments: Schema.Record(Schema.String, ThreadSnapshotAsset),
  /** Host images an agent reply embeds, by the absolute path the reply names. */
  media: Schema.Record(Schema.String, ThreadSnapshotAsset),
  /** Files the owner included, by the path the thread referenced. */
  files: Schema.Record(Schema.String, ThreadSnapshotFile),
});
export type ThreadSnapshotDocument = typeof ThreadSnapshotDocument.Type;

/**
 * What a snapshot carries beyond the conversation itself. Every flag is off unless the owner
 * turns it on.
 */
export const ThreadSnapshotOptions = Schema.Struct({
  /** Command output, search results and rendered tool pages. */
  includeToolOutput: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  includeReasoning: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Proposed plans and todo lists. */
  includePlans: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Files the thread's changes name whose text, as it is on disk now, goes in. */
  includeFiles: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Turns left out, by run id: their messages, work and attachments are not in the file. */
  excludeRunIds: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
});
export type ThreadSnapshotOptions = typeof ThreadSnapshotOptions.Type;

export const ThreadSnapshotFindingKind = Schema.Literals([
  "path",
  "ip",
  "hostname",
  "email",
  "credential",
]);
export type ThreadSnapshotFindingKind = typeof ThreadSnapshotFindingKind.Type;

/**
 * One value in the thread that would identify the machine or hold a secret. Every occurrence
 * shares the id, so one choice covers all of them.
 */
export const ThreadSnapshotFinding = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: ThreadSnapshotFindingKind,
  rule: TrimmedNonEmptyString,
  /** The value as the thread has it. A credential's is cut to its first four characters. */
  label: Schema.String,
});
export type ThreadSnapshotFinding = typeof ThreadSnapshotFinding.Type;

/**
 * What one marked span of the draft document reads as: `original` when its finding is shown,
 * `replacement` when hidden. The draft's `document` holds `\uE000<index>\uE001` in its place.
 */
export const ThreadSnapshotVariant = Schema.Struct({
  findingId: TrimmedNonEmptyString,
  original: Schema.String,
  replacement: Schema.String,
});
export type ThreadSnapshotVariant = typeof ThreadSnapshotVariant.Type;

/** `unavailable` means no scanner could run, so credentials were not checked. */
export const ThreadSnapshotCredentialScan = Schema.Literals(["clean", "findings", "unavailable"]);
export type ThreadSnapshotCredentialScan = typeof ThreadSnapshotCredentialScan.Type;

export const ThreadSnapshotCandidateFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
});
export type ThreadSnapshotCandidateFile = typeof ThreadSnapshotCandidateFile.Type;

export const ThreadSnapshotDraftId = TrimmedNonEmptyString;
export const ThreadSnapshotCode = TrimmedNonEmptyString;

/** Prepared and held on the server; it expires, or ends when published. */
export const ThreadSnapshotDraft = Schema.Struct({
  status: Schema.Literal("draft"),
  draftId: ThreadSnapshotDraftId,
  threadId: ThreadId,
  expiresAt: IsoDateTime,
  findings: Schema.Array(ThreadSnapshotFinding),
  variants: Schema.Array(ThreadSnapshotVariant),
  /**
   * The captured document as JSON, every finding marked, with the bytes of images left out.
   * Publishing shapes and resolves the same document with the same code the preview uses.
   */
  document: Schema.String,
  /** Bytes the left-out images add to the file, by `attachments/<id>` or `media/<key>`. */
  assetBytes: Schema.Record(Schema.String, NonNegativeInt),
  /** Files the thread's changes name that exist on this machine, with the size on disk. */
  candidateFiles: Schema.Array(ThreadSnapshotCandidateFile),
  credentialScan: ThreadSnapshotCredentialScan,
});
export type ThreadSnapshotDraft = typeof ThreadSnapshotDraft.Type;

/** Stored on this server and served at `path` until revoked. */
export const ThreadSnapshotPublished = Schema.Struct({
  status: Schema.Literal("published"),
  code: ThreadSnapshotCode,
  path: TrimmedNonEmptyString,
  threadId: ThreadId,
  title: Schema.String,
  createdAt: IsoDateTime,
  sizeBytes: NonNegativeInt,
  options: ThreadSnapshotOptions,
});
export type ThreadSnapshotPublished = typeof ThreadSnapshotPublished.Type;

/** The snapshot was deleted; its link no longer opens. */
export const ThreadSnapshotRevoked = Schema.Struct({
  status: Schema.Literal("revoked"),
  code: ThreadSnapshotCode,
});
export type ThreadSnapshotRevoked = typeof ThreadSnapshotRevoked.Type;

export const ThreadSnapshotPrepareInput = Schema.Struct({
  threadId: ThreadId,
  /** What capture reads: command output and rendered pages, and files from disk. */
  includeToolOutput: Schema.Boolean,
  includeFiles: Schema.Array(TrimmedNonEmptyString),
});
export type ThreadSnapshotPrepareInput = typeof ThreadSnapshotPrepareInput.Type;

export const ThreadSnapshotPublishInput = Schema.Struct({
  draftId: ThreadSnapshotDraftId,
  /** Finding ids to leave as they are; every other finding is hidden. */
  unmaskIds: Schema.Array(TrimmedNonEmptyString),
  includeReasoning: Schema.Boolean,
  includePlans: Schema.Boolean,
  excludeRunIds: Schema.Array(TrimmedNonEmptyString),
});
export type ThreadSnapshotPublishInput = typeof ThreadSnapshotPublishInput.Type;

export const ThreadSnapshotListInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
});
export type ThreadSnapshotListInput = typeof ThreadSnapshotListInput.Type;

export const ThreadSnapshotRevokeInput = Schema.Struct({ code: ThreadSnapshotCode });
export type ThreadSnapshotRevokeInput = typeof ThreadSnapshotRevokeInput.Type;

const THREAD_SNAPSHOT_ERROR_MESSAGES = {
  thread_unavailable: "This thread cannot be read.",
  draft_unavailable: "This draft expired or was already published. Prepare the snapshot again.",
  snapshot_unavailable: "This snapshot does not exist.",
  viewer_unavailable: "This server has no snapshot viewer build.",
  invalid_selection: "That selection names a value or file the draft does not have.",
  capture_failed: "The thread could not be captured.",
  store_failed: "The snapshot could not be stored.",
} as const;

export class ThreadSnapshotError extends Schema.TaggedError<ThreadSnapshotError>()(
  "ThreadSnapshotError",
  {
    reason: Schema.Literals([
      "thread_unavailable",
      "draft_unavailable",
      "snapshot_unavailable",
      "viewer_unavailable",
      "invalid_selection",
      "capture_failed",
      "store_failed",
    ]),
  },
) {
  override get message(): string {
    return THREAD_SNAPSHOT_ERROR_MESSAGES[this.reason];
  }
}
