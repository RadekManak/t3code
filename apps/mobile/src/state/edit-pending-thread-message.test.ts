import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { QueuedThreadMessage } from "./thread-outbox-model";

const state = vi.hoisted(() => ({
  dispatching: {} as Record<string, true>,
  held: {} as Record<string, true>,
  draft: {
    text: "Existing draft",
    attachments: [] as { id: string }[],
    freshContext: undefined as boolean | undefined,
  },
  confirm: vi.fn(async () => true),
  remove: vi.fn(async () => true),
  flush: vi.fn(async () => {}),
  releaseRelay: vi.fn(async () => true),
}));
vi.mock("../fork/wake/wakeOutbox", () => ({ releaseWakeRelayForEdit: state.releaseRelay }));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: string) => (atom === "dispatching" ? state.dispatching : state.held),
  },
}));
vi.mock("./use-thread-outbox", () => ({
  dispatchingQueuedMessageIdsAtom: "dispatching",
  editingQueuedMessageIdsAtom: "editing",
  holdEditingQueuedMessage: (id: string) => {
    state.held[id] = true;
  },
  releaseEditingQueuedMessage: (id: string) => {
    delete state.held[id];
  },
}));
vi.mock("./thread-outbox", () => ({
  confirmThreadOutboxMessageQueued: state.confirm,
  threadOutboxRevision: () => 1,
}));
vi.mock("./thread-outbox-removal", () => ({ removeThreadOutboxMessage: state.remove }));
vi.mock("./use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  getComposerDraftSnapshot: () => state.draft,
  mergeComposerDraftContent: async (_key: string, message: QueuedThreadMessage) => {
    state.draft = {
      ...state.draft,
      text: `${state.draft.text}\n\n${message.text}`,
      attachments: [...state.draft.attachments, ...message.attachments],
    };
  },
  updateComposerDraftSettings: (_key: string, patch: { readonly freshContext?: boolean }) => {
    state.draft = { ...state.draft, ...patch };
  },
  flushComposerDrafts: state.flush,
  undoComposerDraftMerge: async (_key: string, snapshot: typeof state.draft) => {
    state.draft = snapshot;
  },
}));
import { editPendingThreadMessage } from "./edit-pending-thread-message";

const message: QueuedThreadMessage = {
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("message"),
  commandId: CommandId.make("command"),
  text: "Queued task",
  freshContext: true,
  createdAt: "2026-09-06T10:00:00.000Z",
  attachments: [
    {
      id: "file",
      type: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 10,
      fileUri: "file:///notes.txt",
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  state.dispatching = {};
  state.held = {};
  state.draft = { text: "Existing draft", attachments: [], freshContext: undefined };
  state.confirm.mockResolvedValue(true);
  state.remove.mockResolvedValue(true);
  state.flush.mockResolvedValue(undefined);
  state.releaseRelay.mockReset().mockResolvedValue(true);
});
describe("editing a pending message", () => {
  it("locks delivery and persists text, attachments, and freshContext before removing the queued copy", async () => {
    state.confirm.mockImplementationOnce(async () => {
      expect(state.held[message.messageId]).toBe(true);
      return true;
    });
    state.remove.mockImplementationOnce(async () => {
      expect(state.flush).toHaveBeenCalled();
      expect(state.draft.text).toBe("Existing draft\n\nQueued task");
      expect(state.draft.attachments).toEqual(message.attachments);
      expect(state.draft.freshContext).toBe(true);
      return true;
    });
    expect(await editPendingThreadMessage(message)).toBe(true);
    expect(state.held).toEqual({});
  });
  it("does not reclaim a message already being dispatched", async () => {
    state.dispatching = { [message.messageId]: true };
    expect(await editPendingThreadMessage(message)).toBe(false);
    expect(state.confirm).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Existing draft");
  });
  it("rolls back when a newer queue revision wins", async () => {
    state.remove.mockResolvedValueOnce(false);
    expect(await editPendingThreadMessage(message)).toBe(false);
    expect(state.draft.text).toBe("Existing draft");
  });

  it("restores pinned text only when the waker releases its copy", async () => {
    const pinned: QueuedThreadMessage = {
      ...message,
      attachments: [],
      wakeRelay: {
        environmentId: EnvironmentId.make("waker"),
        command: {
          type: "message.dispatch",
          threadId: message.threadId,
          commandId: message.commandId,
          messageId: message.messageId,
          text: message.text,
          attachments: [],
          createdBy: "user",
          creationSource: "mobile",
          dispatchMode: { type: "start_immediately" },
        },
      },
    };
    state.releaseRelay.mockResolvedValueOnce(false);
    expect(await editPendingThreadMessage(pinned)).toBe(false);
    expect(state.remove).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Existing draft");
    expect(await editPendingThreadMessage(pinned)).toBe(true);
    expect(state.draft.text).toBe("Existing draft\n\nQueued task");
  });
});
