import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { PullRequestRef } from "../pullRequest.ts";
import { PullRequestReviewGuide } from "../pullRequestReviewGuide.ts";

/**
 * A pull request's review guide with the diff its stops point at, so one static page can show
 * the tour with no server. It is served at the same `/s/<code>` route, in the same viewer, as a
 * thread snapshot; the viewer tells them apart by `format`.
 */
export const GUIDE_SNAPSHOT_FORMAT = "t3-guide-snapshot";

export const GuideSnapshotPullRequest = Schema.Struct({
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
  title: Schema.String,
  url: Schema.String,
});
export type GuideSnapshotPullRequest = typeof GuideSnapshotPullRequest.Type;

/** One file's section of the pull request's unified diff, headers included. */
export const GuideSnapshotFile = Schema.Struct({ patch: Schema.String });
export type GuideSnapshotFile = typeof GuideSnapshotFile.Type;

export const GuideSnapshotDocument = Schema.Struct({
  format: Schema.Literal(GUIDE_SNAPSHOT_FORMAT),
  version: Schema.Literal(1),
  capturedAt: IsoDateTime,
  pullRequest: GuideSnapshotPullRequest,
  guide: PullRequestReviewGuide,
  /**
   * Every file a stop names, by its path in the guide. A file shown only through excerpts keeps
   * just the hunks they show. A file the diff lacks is absent.
   */
  files: Schema.Record(Schema.String, GuideSnapshotFile),
});
export type GuideSnapshotDocument = typeof GuideSnapshotDocument.Type;

/** Which pull request a guide link belongs to; the same guide whichever project opened it. */
export const GuideSnapshotPullRequestKey = Schema.Struct({
  /** The forge host, such as `github.com`; a list without it matches every host. */
  host: Schema.optionalKey(TrimmedNonEmptyString),
  repository: TrimmedNonEmptyString,
  number: PositiveInt,
});
export type GuideSnapshotPullRequestKey = typeof GuideSnapshotPullRequestKey.Type;

export const GuideSnapshotDraftId = TrimmedNonEmptyString;
export const GuideSnapshotCode = TrimmedNonEmptyString;

/** Prepared and held on the server; it expires, or ends when published. */
export const GuideSnapshotDraft = Schema.Struct({
  status: Schema.Literal("draft"),
  draftId: GuideSnapshotDraftId,
  expiresAt: IsoDateTime,
  /** The document as JSON, exactly as publishing stores it. */
  document: Schema.String,
  sizeBytes: NonNegativeInt,
});
export type GuideSnapshotDraft = typeof GuideSnapshotDraft.Type;

/** Stored on this server and served at `path` until revoked. */
export const GuideSnapshotPublished = Schema.Struct({
  status: Schema.Literal("published"),
  code: GuideSnapshotCode,
  path: TrimmedNonEmptyString,
  pullRequest: GuideSnapshotPullRequestKey,
  /** The pull request's title when the guide was shared. */
  title: Schema.String,
  /** The commit the guide was written for. */
  headSha: TrimmedNonEmptyString,
  createdAt: IsoDateTime,
  sizeBytes: NonNegativeInt,
});
export type GuideSnapshotPublished = typeof GuideSnapshotPublished.Type;

export const GuideSnapshotRevoked = Schema.Struct({
  status: Schema.Literal("revoked"),
  code: GuideSnapshotCode,
});
export type GuideSnapshotRevoked = typeof GuideSnapshotRevoked.Type;

export const GuideSnapshotPrepareInput = PullRequestRef;
export type GuideSnapshotPrepareInput = typeof GuideSnapshotPrepareInput.Type;

export const GuideSnapshotPublishInput = Schema.Struct({ draftId: GuideSnapshotDraftId });
export type GuideSnapshotPublishInput = typeof GuideSnapshotPublishInput.Type;

export const GuideSnapshotListInput = Schema.Struct({
  pullRequest: Schema.optionalKey(GuideSnapshotPullRequestKey),
});
export type GuideSnapshotListInput = typeof GuideSnapshotListInput.Type;

export const GuideSnapshotRevokeInput = Schema.Struct({ code: GuideSnapshotCode });
export type GuideSnapshotRevokeInput = typeof GuideSnapshotRevokeInput.Type;

const GUIDE_SNAPSHOT_ERROR_MESSAGES = {
  guide_unavailable: "This pull request has no review guide to share.",
  draft_unavailable: "This draft expired or was already published. Prepare the guide again.",
  snapshot_unavailable: "This link does not exist.",
  viewer_unavailable: "This server has no snapshot viewer build.",
  capture_failed: "The guide could not be captured.",
  store_failed: "The guide could not be stored.",
} as const;

export class GuideSnapshotError extends Schema.TaggedError<GuideSnapshotError>()(
  "GuideSnapshotError",
  {
    reason: Schema.Literals([
      "guide_unavailable",
      "draft_unavailable",
      "snapshot_unavailable",
      "viewer_unavailable",
      "capture_failed",
      "store_failed",
    ]),
  },
) {
  override get message(): string {
    return GUIDE_SNAPSHOT_ERROR_MESSAGES[this.reason];
  }
}
