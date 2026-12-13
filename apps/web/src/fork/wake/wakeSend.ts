import { relayableMessageDispatch } from "@t3tools/client-runtime/fork/wake";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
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
import {
  environmentSession,
  readEnvironmentScope,
  readEnvironmentScopeDenied,
} from "~/state/session";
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

function canSendTo(target: EnvironmentId) {
  return (
    appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(target)) === "connected" &&
    (readEnvironmentScope(target, AuthOrchestrationOperateScope) ||
      readEnvironmentScopeDenied(target, AuthOrchestrationOperateScope))
  );
}

// A reconnect refetches the session, so releasing on "connected" alone fails the send's scope check.
function watchSendReadiness(target: EnvironmentId, check: () => void) {
  const stopPhase = subscribeAtomChanges(
    environmentPresentations.connectionPhaseAtom(target),
    check,
  );
  const stopSession = subscribeAtomChanges(environmentSession.sessionStateAtom(target), check);
  return () => {
    stopPhase();
    stopSession();
  };
}

export function waitForWakingEnvironment(waker: EnvironmentId, target: EnvironmentId) {
  return (settle: (ready: boolean) => void) => {
    const check = () => {
      if (canSendTo(target)) settle(true);
    };
    const stop = watchSendReadiness(target, check);
    let cancelled = false;
    if (appAtomRegistry.get(environmentPresentations.connectionPhaseAtom(target)) === "connected")
      queueMicrotask(check);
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
    const route = wakeEnvironment.threadChoiceAtom(thread);
    const check = () => {
      if (canSendTo(thread.environmentId) && !appAtomRegistry.get(route).pending) settle(true);
    };
    const stopReadiness = watchSendReadiness(thread.environmentId, check);
    const stopRoute = subscribeAtomChanges(route, check);
    check();
    return () => {
      stopReadiness();
      stopRoute();
    };
  };
}

export async function relayWebSend(
  waker: EnvironmentId,
  target: EnvironmentId,
  input: Parameters<typeof relayableMessageDispatch>[0],
  draftTarget: ComposerThreadTarget,
  rawDraftText: string,
) {
  const command = relayableMessageDispatch(
    input,
    CommandId.make(`composer:${input.message.messageId}`),
  );
  if (command === null) return "failed";
  const drafts = useComposerDraftStore.getState();
  const original = drafts.getComposerDraft(draftTarget);
  const result = await runAtomCommand(
    appAtomRegistry,
    wakeEnvironment.enqueue,
    {
      environmentId: waker,
      input: {
        targetEnvironmentId: target,
        command,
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
