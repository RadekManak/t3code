import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { canRestoreWakeRelayItem } from "@t3tools/contracts/rpc";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { useWakeChoice, wakeEnvironment, wakeSettingsAnchor } from "./wakeState";
import { restoreWebRelayDraft } from "./wakeSend";

export function WakeBannerAction({ target }: { readonly target: EnvironmentId }) {
  const { waker, setup } = useWakeChoice(target);
  const gt = useGT();
  const m = useMessages();
  const wake = useAtomCommand(wakeEnvironment.send, { reportFailure: false, reportDefect: false });
  const [status, setStatus] = useState<"idle" | "sending" | "sent">("idle");
  if (waker === null) {
    return setup === null ? null : (
      <Button
        size="xs"
        variant="ghost"
        render={
          <Link to="/settings/connections" hash={wakeSettingsAnchor(setup.environmentId, target)} />
        }
      >
        <T>Set up wake…</T>
      </Button>
    );
  }
  const send = async () => {
    setStatus("sending");
    const result = await wake({
      environmentId: waker.environmentId,
      input: { environmentId: target },
    });
    setStatus(result._tag === "Success" ? "sent" : "idle");
    if (result._tag === "Failure")
      toastManager.add({ type: "error", title: m(msg("The wake signal could not be sent.")) });
  };
  return (
    <Button
      size="xs"
      variant="ghost"
      onClick={() => void send()}
      disabled={status === "sending"}
      title={status === "sent" ? gt`Wake signal sent.` : undefined}
    >
      {status === "sending"
        ? gt`Waking…`
        : status === "sent"
          ? gt`Wake again`
          : gt({ context: "wake a computer from sleep" })`Wake`}
    </Button>
  );
}

export function WakePendingRows({
  thread,
  targetLabel,
  draftTarget,
  acknowledged,
}: {
  readonly thread: ScopedThreadRef;
  readonly targetLabel: string;
  readonly draftTarget: ComposerThreadTarget;
  readonly acknowledged: ReadonlySet<MessageId>;
}) {
  const gt = useGT();
  const m = useMessages();
  const rows = useAtomValue(wakeEnvironment.messagesAtom(thread));
  const cancel = useAtomCommand(wakeEnvironment.cancel, { reportFailure: false });
  const retry = useAtomCommand(wakeEnvironment.retry, { reportFailure: false });
  return rows
    .filter(({ item }) => !acknowledged.has(item.command.messageId))
    .map(({ item, waker, delivered, canManage, awaitingSnapshot }) => {
      const target = {
        environmentId: waker.environmentId,
        input: { commandId: item.command.commandId },
      };
      const failed = item.state.type === "failed";
      const expired = failed && item.state.reason === "expired";
      const waiting = !delivered && item.state.type === "waiting";
      const status = failed
        ? expired
          ? gt`This message expired.`
          : item.state.reason === "link-unavailable"
            ? gt`Link expired, relink`
            : gt`The environment rejected this message.`
        : delivered || item.state.type === "delivering"
          ? gt`Delivering message…`
          : item.wakeWindowEndedAt !== null
            ? gt`Not awake yet.`
            : gt`Waking ${{ targetLabel }}… via ${{ waker: waker.label }}`;
      const restore = async () => {
        const result = await cancel(target);
        if (result._tag === "Failure") {
          toastManager.add({ type: "error", title: m(msg("The message could not be restored.")) });
          return;
        }
        restoreWebRelayDraft(draftTarget, item);
      };
      return (
        <div key={item.command.commandId} className="chat-content-lane py-2">
          <div className="ml-auto w-fit max-w-full space-y-1 rounded-xl bg-muted px-3 py-2">
            <p className="whitespace-pre-wrap break-words text-sm">
              {item.rawDraftText ?? item.command.text}
            </p>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span role="status">{status}</span>
              {canManage && waiting && item.wakeWindowEndedAt !== null ? (
                <Button size="xs" variant="ghost" onClick={() => void retry(target)}>
                  <T>Wake again</T>
                </Button>
              ) : null}
              {canManage &&
              !awaitingSnapshot &&
              (failed || waiting) &&
              canRestoreWakeRelayItem(item) ? (
                <Button size="xs" variant="ghost" onClick={() => void restore()}>
                  <T>Restore to draft</T>
                </Button>
              ) : null}
              {canManage && failed ? (
                <Button size="xs" variant="ghost" onClick={() => void cancel(target)}>
                  <T>Dismiss</T>
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      );
    });
}
