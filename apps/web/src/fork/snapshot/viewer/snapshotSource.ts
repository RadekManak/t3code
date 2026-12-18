import {
  applyCommandOutputFrame,
  EMPTY_COMMAND_OUTPUT,
} from "@t3tools/client-runtime/state/command-output";
import { GUIDE_SNAPSHOT_FORMAT, GuideSnapshotDocument } from "@t3tools/contracts/guideSnapshot";
import {
  THREAD_SNAPSHOT_SCRIPT_ID,
  ThreadSnapshotDocument,
} from "@t3tools/contracts/threadSnapshot";
import { type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";

import type { TurnItemSource } from "../../../components/chat/timelineRowContext";
import {
  applyGuestStreamEvent,
  initialGuestStreamState,
  type GuestStreamState,
} from "../../../components/guest/guestStream.logic";

const decodeDocument = Schema.decodeUnknownSync(Schema.toCodecJson(ThreadSnapshotDocument));
const decodeGuideDocument = Schema.decodeUnknownSync(Schema.toCodecJson(GuideSnapshotDocument));

/** The document in this file: a thread's recording, or a review guide with its diff. */
export function readSnapshotDocument():
  | { readonly kind: "thread"; readonly doc: ThreadSnapshotDocument }
  | { readonly kind: "guide"; readonly doc: GuideSnapshotDocument } {
  const text = document.getElementById(THREAD_SNAPSHOT_SCRIPT_ID)?.textContent;
  if (!text) throw new Error("This file holds no snapshot.");
  const json: unknown = JSON.parse(text);
  const format =
    typeof json === "object" && json !== null && "format" in json ? json.format : undefined;
  return format === GUIDE_SNAPSHOT_FORMAT
    ? { kind: "guide", doc: decodeGuideDocument(json) }
    : { kind: "thread", doc: decodeDocument(json) };
}

/**
 * Replays the recording through the guest page's own reducer: the stream first, then every
 * history page along its cursor chain, so the whole thread is present and no "load earlier"
 * control is left.
 */
export function replaySnapshot(doc: ThreadSnapshotDocument): GuestStreamState {
  let state = initialGuestStreamState;
  for (const event of doc.stream) state = applyGuestStreamEvent(state, event);
  for (const { cursor, page } of doc.history) {
    state = applyGuestStreamEvent(state, { type: "history-page", cursor, page });
  }
  return state;
}

/** Expanded rows read the recorded bodies and command output instead of the guest routes. */
export function snapshotTurnItemSource(doc: ThreadSnapshotDocument): TurnItemSource {
  const detail = Atom.family((itemId: string) =>
    Atom.make(Effect.succeed(doc.items[itemId] ?? { item: null })),
  );
  const output = Atom.family((itemId: string) =>
    Atom.make(
      Effect.succeed(
        (doc.commandOutputs[itemId] ?? []).reduce(applyCommandOutputFrame, EMPTY_COMMAND_OUTPUT),
      ),
    ),
  );
  return {
    detail: ({ itemId }) => detail(itemId),
    commandOutput: ({ itemId }) => output(itemId),
  };
}

/**
 * Attachment URLs for the timeline's items. The timeline rebuilds its rows when the map changes
 * identity, so an equal map is handed back as the same one.
 */
export function attachmentUrlCache() {
  let previous: ReadonlyMap<string, string> = new Map();
  return (
    items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
    urlOf: (attachmentId: string) => string | undefined,
  ): ReadonlyMap<string, string> => {
    const next = new Map(
      items.flatMap(({ item }) =>
        item.type === "user_message"
          ? item.attachments.flatMap((attachment) => {
              const url = urlOf(attachment.id);
              return url === undefined ? [] : [[attachment.id, url] as const];
            })
          : [],
      ),
    );
    const same =
      next.size === previous.size && [...next].every(([id, url]) => previous.get(id) === url);
    if (!same) previous = next;
    return previous;
  };
}

/** Browsers refuse to navigate to a data: URL, so a picture or file opens through a blob. */
export function openDataUri(dataUri: string, download?: string) {
  const [head = "", body = ""] = dataUri.split(/,(.*)/s);
  const mime = head.slice(5).replace(/;base64$/, "") || "application/octet-stream";
  const bytes = head.endsWith(";base64")
    ? Uint8Array.from(atob(body), (char) => char.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(body));
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  if (download) {
    const link = document.createElement("a");
    link.href = url;
    link.download = download;
    link.click();
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}
