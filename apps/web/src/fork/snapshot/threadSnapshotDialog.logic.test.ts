import type { ThreadSnapshotVariant } from "@t3tools/contracts/threadSnapshot";
import { snapshotMark, type SnapshotJson } from "@t3tools/shared/fork/threadSnapshot";
import { describe, expect, it } from "vite-plus/test";

import {
  excludedRunIds,
  INITIAL_SNAPSHOT_CHOICES,
  previewSnapshot,
  snapshotPublicLink,
  snapshotTurns,
} from "./threadSnapshotDialog.logic";
import { previewSpans, stripSnapshotDecoration } from "./viewer/snapshotSpans";

const variants: ReadonlyArray<ThreadSnapshotVariant> = [
  { findingId: "email", original: "me@example.com", replacement: "‹email›" },
  { findingId: "root", original: "/home/me/repo/", replacement: "" },
  { findingId: "home", original: "/home/me", replacement: "~" },
];

const row = (position: number, runId: string, text: string): SnapshotJson => ({
  position,
  item: { id: `item-${position}`, type: "user_message", runId, text, attachments: [] },
});

const document: SnapshotJson = {
  stream: [{ type: "thread", items: [row(2, "run-b", "second"), row(1, "run-a", "first")] }],
  history: [{ page: { items: [row(1, "run-a", "first")] } }],
  items: {},
  commandOutputs: {},
  renders: {},
  attachments: {},
  media: {},
  files: {},
  note: `Mail ${snapshotMark(0)}, open ${snapshotMark(1)}src/a.ts, cd ${snapshotMark(2)}`,
};

describe("thread snapshot review", () => {
  it("lists each turn once in order and leaves out turns outside the range or skipped", () => {
    const turns = snapshotTurns(document, variants, new Set());
    expect(turns.map((turn) => turn.runId)).toEqual(["run-a", "run-b"]);
    expect(excludedRunIds(turns, { range: { start: 1, end: 1 }, skipped: new Set() })).toEqual(
      new Set(["run-a"]),
    );
    const preview = previewSnapshot({
      document,
      variants,
      assetBytes: {},
      choices: INITIAL_SNAPSHOT_CHOICES,
      excludeRunIds: new Set(["run-a"]),
    });
    expect(JSON.stringify(preview.document)).not.toContain("first");
    expect(preview.counts.get("email")).toBe(1);
  });

  it("finds every resolved span, and lets a removed project root mark the path after it", () => {
    const visible = new Set(["home"]);
    const preview = previewSnapshot({
      document,
      variants,
      assetBytes: {},
      choices: { ...INITIAL_SNAPSHOT_CHOICES, visible },
      excludeRunIds: new Set(),
    });
    const note = (preview.document as { readonly note: string }).note;
    expect(stripSnapshotDecoration(note)).toBe("Mail ‹email›, open src/a.ts, cd /home/me");
    const spans = previewSpans(note, variants, visible).map((span) => ({
      text: note.slice(span.start, span.end),
      look: span.look,
      variantIndex: span.variantIndex,
    }));
    expect(spans).toEqual([
      { text: "‹email›", look: "pill", variantIndex: 0 },
      { text: "src/a.ts", look: "rewrite", variantIndex: 1 },
      { text: "/home/me", look: "shown", variantIndex: 2 },
    ]);
  });

  it("links through the tunnel host when there is one, and otherwise through the server itself", () => {
    expect(
      snapshotPublicLink({
        path: "/s/abc",
        tunnelHostname: "prod-a1.example.com",
        httpBaseUrl: "http://localhost:3773",
      }),
    ).toEqual({
      url: "https://prod-a1.example.com/s/abc",
      downloadUrl: "https://prod-a1.example.com/s/abc?download=1",
      viaConnect: true,
    });
    expect(
      snapshotPublicLink({
        path: "/s/abc",
        tunnelHostname: "bad host;touch x",
        httpBaseUrl: "http://localhost:3773",
      })?.url,
    ).toBe("http://localhost:3773/s/abc");
  });
});
