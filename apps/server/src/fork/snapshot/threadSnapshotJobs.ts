import {
  ThreadSnapshotError,
  type ThreadSnapshotCredentialScan,
  type ThreadSnapshotVariant,
} from "@t3tools/contracts/threadSnapshot";
import {
  resolveSnapshot,
  shapeSnapshot,
  type SnapshotJson,
} from "@t3tools/shared/fork/threadSnapshot";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { projectTurnItemForDetail } from "../../orchestration-v2/WireProjection.ts";
import * as Gitleaks from "./Gitleaks.ts";
import type { DraftSummary, PrepareRequest, PublishRequest } from "./SnapshotWorker.ts";
import * as ThreadSnapshotCapture from "./ThreadSnapshotCapture.ts";
import { scriptJson } from "./snapshotPages.ts";
import {
  type Candidate,
  documentStrings,
  identifiersIn,
  markDocument,
  planRedactions,
  type RedactionPatterns,
  redactionPatterns,
} from "./threadSnapshotRedaction.ts";

/**
 * The work behind a thread snapshot. It blocks for seconds on a long thread, so it runs in the
 * child process `SnapshotWorker` starts, never in the server's own.
 */

const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
/** Characters read for identifiers between turns for the scanner. */
const READ_SLICE = 64 * 1024;

/** The draft file: written and read back only here. */
type Draft = {
  readonly document: SnapshotJson;
  readonly variants: ReadonlyArray<ThreadSnapshotVariant>;
};

/** Plain JSON both ways: the draft holds only what `markDocument` made of a JSON document. */
const toJson = (value: SnapshotJson | Draft) => JSON.stringify(value);
const parseDraft = (text: string) => JSON.parse(text) as Draft;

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

/** Gives way as it reads, or the scanner beside it could not start until this was done. */
const findIdentifiers = Effect.fn("threadSnapshotJobs.findIdentifiers")(function* (
  strings: ReadonlySet<string>,
  patterns: RedactionPatterns,
) {
  const found = new Map<string, ReadonlyArray<Candidate>>();
  let read = 0;
  for (const text of strings) {
    const identifiers = identifiersIn(text, patterns);
    if (identifiers.length > 0) found.set(text, identifiers);
    read += text.length;
    if (read < READ_SLICE) continue;
    read = 0;
    yield* Effect.yieldNow;
  }
  return found;
});

export const prepareDraft = Effect.fn("threadSnapshotJobs.prepareDraft")(function* (
  request: Omit<PrepareRequest, "kind">,
) {
  const capture = yield* ThreadSnapshotCapture.ThreadSnapshotCapture;
  const gitleaks = yield* Gitleaks.Gitleaks;
  const username = yield* HostProcess.Username;
  const opened = yield* capture.open(request.threadId);
  // The stored items are scanned while the rest of the thread is captured, then only the text the
  // capture adds to them.
  const itemStrings = documentStrings(
    opened.items.map(projectTurnItemForDetail) as unknown as SnapshotJson,
  );
  const scanningItems = yield* Effect.forkChild(gitleaks.scan(itemStrings));
  const captured = yield* capture.capture(opened, request);
  const strings = documentStrings(captured.document);
  const patterns = redactionPatterns({
    homeDirectory: yield* HostProcess.HomeDirectory,
    hostname: yield* HostProcess.Hostname,
    ...(username === null ? {} : { username }),
    workspaceRoots: opened.workspaceRoots,
  });
  const [identifiers, ...scans] = yield* Effect.all(
    [
      findIdentifiers(strings, patterns),
      gitleaks.scan(strings.difference(itemStrings)),
      Fiber.join(scanningItems),
    ],
    { concurrency: "unbounded" },
  );
  const plan = planRedactions(
    strings,
    identifiers,
    scans.flatMap((scan) => (scan.status === "scanned" ? scan.secrets : [])),
  );
  const draft: Draft = markDocument(captured.document, plan);
  const credentialScan: ThreadSnapshotCredentialScan = scans.some(
    (scan) => scan.status === "unavailable",
  )
    ? "unavailable"
    : plan.findings.some((finding) => finding.kind === "credential")
      ? "findings"
      : "clean";
  const sent = withoutAssetBytes(draft.document);
  return {
    summary: {
      title: opened.thread.title,
      findings: plan.findings,
      variants: draft.variants,
      assetBytes: sent.assetBytes,
      candidateFiles: captured.candidateFiles,
      credentialScan,
    } satisfies DraftSummary,
    // Text, so the client parses the same JSON that publishing will shape.
    sent: toJson(sent.document),
    draft: toJson(draft),
  };
});

export const publishDocument = Effect.fn("threadSnapshotJobs.publishDocument")(function* (
  { options, unmaskIds }: Omit<PublishRequest, "kind">,
  draftJson: string,
) {
  const draft = parseDraft(draftJson);
  const shaped = shapeSnapshot(draft.document, {
    includeToolOutput: options.includeToolOutput,
    includeReasoning: options.includeReasoning,
    includePlans: options.includePlans,
    excludeRunIds: new Set(options.excludeRunIds),
  });
  const document = Buffer.from(
    scriptJson(resolveSnapshot(shaped, draft.variants, new Set(unmaskIds))),
  );
  if (document.length > MAX_DOCUMENT_BYTES) {
    return yield* new ThreadSnapshotError({ reason: "capture_failed" });
  }
  return document;
});
