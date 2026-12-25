import {
  GuideSnapshotError,
  type GuideSnapshotFile,
  type GuideSnapshotPullRequest,
} from "@t3tools/contracts/guideSnapshot";
import { type PullRequestDiffResult, type PullRequestRef } from "@t3tools/contracts/pullRequest";
import { type PullRequestReviewGuide } from "@t3tools/contracts/pullRequestReviewGuide";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { managedWorktreesDirectories } from "../../worktreesDirectory.ts";
import { headerPath } from "../../pullRequest/pullRequestReviewGuideNormalize.ts";
import * as PullRequestReviewGuideService from "../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../pullRequest/PullRequestService.ts";

const MAX_DIFF_PAGES = 50;

const isGuideSnapshotError = Schema.is(GuideSnapshotError);

interface CapturedGuide {
  readonly pullRequest: GuideSnapshotPullRequest;
  /** The forge host, from the pull request's URL. */
  readonly host: string | null;
  readonly guide: PullRequestReviewGuide;
  readonly files: Record<string, GuideSnapshotFile>;
  /** The project's checkout, to scrub from what is shared. */
  readonly workspaceRoot: string | null;
  /** Where guides are written, each in a `review-guide-*` checkout whose paths the text can name. */
  readonly worktreesDirectories: ReadonlyArray<string>;
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
};

export class GuideSnapshotCapture extends Context.Service<
  GuideSnapshotCapture,
  {
    /** The saved guide, its pull request, and the diff of every file a stop names. */
    readonly capture: (input: PullRequestRef) => Effect.Effect<CapturedGuide, GuideSnapshotError>;
  }
>()("t3/fork/snapshot/GuideSnapshotCapture") {}

/** The path a file's section of a unified diff is shown under: its new name, or its old when deleted. */
function sectionPath(section: string): string | null {
  let oldPath: string | null = null;
  let renamedTo: string | null = null;
  for (const line of section.split("\n")) {
    if (line.startsWith("@@")) break;
    if (line.startsWith("+++ ")) {
      return headerPath(line, "b/") ?? oldPath;
    }
    if (line.startsWith("--- ")) oldPath = headerPath(line, "a/");
    else if (line.startsWith("rename to ")) renamedTo = line.slice("rename to ".length);
  }
  if (renamedTo !== null) return renamedTo;
  const names = /^diff --git a\/(.+) b\/(.+)$/.exec(section.split("\n", 1)[0] ?? "");
  return names?.[2] ?? oldPath;
}

/** Splits a multi-file unified diff into each file's section, keyed by its path. */
export function patchSectionsByPath(patch: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const section of patch.split(/^(?=diff --git )/m)) {
    if (!section.startsWith("diff --git ")) continue;
    const path = sectionPath(section);
    if (path !== null) sections.set(path, section.endsWith("\n") ? section : `${section}\n`);
  }
  return sections;
}

function guidePaths(guide: PullRequestReviewGuide): Set<string> {
  return new Set(
    guide.stops.flatMap((stop) => [
      ...stop.excerpts.map((excerpt) => excerpt.path),
      ...stop.files.map((file) => file.path),
      ...stop.notes.map((note) => note.path),
    ]),
  );
}

interface LineRange {
  readonly side: "old" | "new";
  readonly start: number;
  readonly end: number;
}

/**
 * What the tour shows of each file: `"full"` where a stop lists it without an excerpt (the stop
 * renders its whole diff), else the excerpt and note lines. A shared page carries no more.
 */
function guideFileViews(
  guide: PullRequestReviewGuide,
): Map<string, "full" | ReadonlyArray<LineRange>> {
  const views = new Map<string, "full" | Array<LineRange>>();
  const addRange = (path: string, range: LineRange) => {
    const view = views.get(path);
    if (view === "full") return;
    views.set(path, [...(view ?? []), range]);
  };
  for (const stop of guide.stops) {
    const excerptPaths = new Set(stop.excerpts.map((excerpt) => excerpt.path));
    for (const file of stop.files) {
      if (!excerptPaths.has(file.path)) views.set(file.path, "full");
    }
    for (const excerpt of stop.excerpts) addRange(excerpt.path, excerpt);
    for (const note of stop.notes) {
      addRange(note.path, { side: "new", start: note.line, end: note.line });
    }
  }
  return views;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** The file's diff section with only the hunks that touch `ranges`; null when none do. */
export function trimPatchToRanges(
  section: string,
  ranges: ReadonlyArray<LineRange>,
): string | null {
  const [header = "", ...hunks] = section.split(/^(?=@@ )/m);
  const kept = hunks.filter((hunk) => {
    const match = HUNK_HEADER.exec(hunk);
    if (match === null) return false;
    const span = (start: string | undefined, count: string | undefined) => {
      const first = Number(start);
      return { first, last: first + Number(count ?? "1") - 1 };
    };
    const old = span(match[1], match[2]);
    const next = span(match[3], match[4]);
    return ranges.some((range) => {
      const lines = range.side === "old" ? old : next;
      return range.start <= lines.last && range.end >= lines.first;
    });
  });
  return kept.length === 0 ? null : header + kept.join("");
}

const make = Effect.gen(function* () {
  const pullRequests = yield* PullRequestService.PullRequestService;
  const reviewGuides = yield* PullRequestReviewGuideService.PullRequestReviewGuideService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const read = Effect.fn("GuideSnapshotCapture.read")(function* (input: PullRequestRef) {
    const { guide } = yield* reviewGuides.get(input);
    if (guide === null) return yield* new GuideSnapshotError({ reason: "guide_unavailable" });
    const detail = yield* pullRequests.detail(input);

    const wanted = guidePaths(guide);
    const views = guideFileViews(guide);
    const files: Record<string, GuideSnapshotFile> = {};
    let cursor: string | null = null;
    for (let page = 0; page < MAX_DIFF_PAGES; page++) {
      const result: PullRequestDiffResult = yield* pullRequests.diff({
        ...input,
        ...(cursor === null ? {} : { cursor }),
      });
      for (const [path, section] of patchSectionsByPath(result.patch)) {
        if (!wanted.delete(path)) continue;
        const view = views.get(path);
        const patch =
          view === undefined || view === "full" ? section : trimPatchToRanges(section, view);
        if (patch !== null) files[path] = { patch };
      }
      cursor = result.nextCursor;
      if (cursor === null || wanted.size === 0) break;
    }

    const project = yield* projects.get(input.projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    return {
      pullRequest: {
        repository: detail.repository,
        number: detail.number,
        title: detail.title,
        url: detail.url,
      },
      host: hostOf(detail.url) ?? input.host ?? null,
      guide,
      files,
      workspaceRoot: project?.workspaceRoot ?? null,
      worktreesDirectories:
        settings === null
          ? [config.worktreesDir]
          : managedWorktreesDirectories(settings, config.worktreesDir, path, homeDirectory),
    } satisfies CapturedGuide;
  });

  const capture = (input: PullRequestRef) =>
    pullRequests.withRoutingCredential(input, read(input)).pipe(
      Effect.catchIf(
        (cause) => !isGuideSnapshotError(cause),
        (cause) =>
          Effect.logWarning("Guide snapshot capture failed.", { cause }).pipe(
            Effect.andThen(Effect.fail(new GuideSnapshotError({ reason: "capture_failed" }))),
          ),
      ),
    );

  return GuideSnapshotCapture.of({ capture });
});

export const layer = Layer.effect(GuideSnapshotCapture, make);
