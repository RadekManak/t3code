import type { relayableSend } from "@t3tools/client-runtime/fork/wake";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type WakeRelayItem } from "@t3tools/contracts/rpc";
import { getMessages, msg } from "gt-react";

import { composerDraftContentChanged } from "~/components/chat/composerSend.logic";
import { restoreComposerDraft } from "~/components/chat/chatViewSend";
import { composerSendSettingsChanged } from "~/components/chat/preparingComposerImages";
import { type ComposerThreadTarget, useComposerDraftStore } from "~/composerDraftStore";
import { toastManager } from "~/components/ui/toast";
import {
  asKnownContextRecord,
  previewAnnotationFromRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
} from "~/lib/composerContextRecords";
import { appAtomRegistry, subscribeAtomChanges } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";
import { wakeEnvironment } from "./wakeState";

export const readWakeChoice = (id: EnvironmentId) =>
  appAtomRegistry.get(wakeEnvironment.choiceAtom(id));
export const readThreadWakeChoice = (thread: ScopedThreadRef) =>
  appAtomRegistry.get(wakeEnvironment.threadChoiceAtom(thread));

export function sendWakeFrom(waker: EnvironmentId, target: EnvironmentId) {
  return runAtomCommand(
    appAtomRegistry,
    wakeEnvironment.send,
    {
      environmentId: waker,
      input: { environmentId: target },
    },
    { reportFailure: false, reportDefect: false },
  );
}

export function waitForWakingEnvironment(waker: EnvironmentId, target: EnvironmentId) {
  return (settle: (ready: boolean) => void) => {
    const phase = environmentPresentations.connectionPhaseAtom(target);
    const stop = subscribeAtomChanges(phase, (state) => {
      if (state === "connected") settle(true);
    });
    let cancelled = false;
    if (appAtomRegistry.get(phase) === "connected") queueMicrotask(() => settle(true));
    else
      void sendWakeFrom(waker, target).then(async (result) => {
        if (result._tag === "Failure" && !cancelled) {
          const m = await getMessages();
          if (cancelled) return;
          toastManager.add({ type: "error", title: m(msg("The wake signal could not be sent.")) });
          settle(false);
        }
      });
    return () => {
      cancelled = true;
      stop();
    };
  };
}

export function waitForWakeRelay(thread: ScopedThreadRef) {
  return (settle: (ready: boolean) => void) => {
    const phase = environmentPresentations.connectionPhaseAtom(thread.environmentId);
    const route = wakeEnvironment.threadChoiceAtom(thread);
    const check = () => {
      if (appAtomRegistry.get(phase) === "connected" && !appAtomRegistry.get(route).pending) {
        settle(true);
      }
    };
    const stopPhase = subscribeAtomChanges(phase, check);
    const stopRoute = subscribeAtomChanges(route, check);
    check();
    return () => {
      stopPhase();
      stopRoute();
    };
  };
}

export async function relayWebSend(
  waker: EnvironmentId,
  target: EnvironmentId,
  input: Parameters<typeof relayableSend>[0],
  draftTarget: ComposerThreadTarget,
  rawDraftText: string,
) {
  const relayed = wakeEnvironment.relayableVia(
    appAtomRegistry,
    waker,
    input,
    CommandId.make(`composer:${input.message.messageId}`),
  );
  if (relayed === null) return "failed";
  const drafts = useComposerDraftStore.getState();
  const original = drafts.getComposerDraft(draftTarget);
  const result = await runAtomCommand(
    appAtomRegistry,
    wakeEnvironment.enqueue,
    {
      environmentId: waker,
      input: {
        targetEnvironmentId: target,
        ...relayed,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        rawDraftText,
      },
    },
    { reportFailure: false, reportDefect: false },
  );
  if (result._tag !== "Success") return "failed";
  const current = useComposerDraftStore.getState().getComposerDraft(draftTarget);
  if (
    composerDraftContentChanged(original, current) ||
    composerSendSettingsChanged(original, current)
  )
    return "edited";
  drafts.clearComposerContent(draftTarget);
  return "cleared";
}

export function restoreWebRelayDraft(draftTarget: ComposerThreadTarget, item: WakeRelayItem) {
  const records = (item.command.context?.records ?? []).flatMap((record) => {
    const known = asKnownContextRecord(record);
    return known === undefined ? [] : [known];
  });
  restoreComposerDraft(draftTarget, {
    draftText: item.rawDraftText ?? item.command.text,
    messageText: item.command.text,
    images: [],
    files: [],
    attachments: [],
    terminalContexts: records
      .filter((record) => record.kind === "terminal")
      .map((record) => terminalContextDraftFromRecord(record, item.command.threadId)),
    previewAnnotations: records
      .filter((record) => record.kind === "preview-annotation")
      .map(previewAnnotationFromRecord),
    reviewComments: records
      .filter((record) => record.kind === "review-comment")
      .map(reviewCommentFromRecord),
    threadContexts: records.filter((record) => record.kind === "thread"),
    environmentContexts: records.filter((record) => record.kind === "environment"),
    replyTo: records.find((record) => record.kind === "response") ?? null,
  });
}
