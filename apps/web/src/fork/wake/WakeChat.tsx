import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { canRestoreWakeRelayItem } from "@t3tools/contracts/rpc";
import { msg, T, useGT, useMessages } from "gt-react";
import { Clock3Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { toastManager } from "~/components/ui/toast";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { useWakeChoice, wakeEnvironment, wakeSettingsAnchor } from "./wakeState";
import { restoreWebRelayDraft } from "./wakeSend";
import { useWakePresence } from "./WakePresence";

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

function PendingClock({
  targetLabel,
  onEdit,
}: {
  readonly targetLabel: string;
  readonly onEdit: (() => void) | null;
}) {
  const gt = useGT();
  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        render={
          <button
            type="button"
            className="flex items-center gap-1 rounded-sm px-1 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
      >
        <Clock3Icon aria-hidden className="size-3" />
        {gt({ context: "message not yet sent" })`Pending`}
      </PopoverTrigger>
      <PopoverPopup side="top" align="end" className="max-w-72">
        <p className="text-sm font-medium">{gt`Waiting for ${{ targetLabel }}`}</p>
        <p className="mt-1 text-xs text-muted-foreground">
          <T>It's waking up and gets this message when it's ready.</T>
        </p>
        {onEdit ? (
          <div className="mt-2 flex justify-end">
            <PopoverClose render={<Button size="xs" variant="ghost-muted" onClick={onEdit} />}>
              <T>Edit</T>
            </PopoverClose>
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}

/**
 * Messages a waker holds for this thread, shown like sent messages with the usual pending clock.
 * Only a failure adds a line, under the message.
 */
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
  const presence = useWakePresence(thread.environmentId);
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
      const waiting = !delivered && item.state.type === "waiting";
      // A wake started since, from anywhere, outranks the window this message saw end.
      const asleep =
        waiting &&
        presence?.state !== "waking" &&
        (item.wakeWindowEndedAt !== null || presence?.state === "failed");
      const restore = async () => {
        const result = await cancel(target);
        if (result._tag === "Failure") {
          toastManager.add({ type: "error", title: m(msg("The message could not be restored.")) });
          return;
        }
        restoreWebRelayDraft(draftTarget, item);
      };
      const edit =
        canManage && !awaitingSnapshot && (failed || waiting) && canRestoreWakeRelayItem(item)
          ? () => void restore()
          : null;
      const problem = failed
        ? item.state.reason === "expired"
          ? gt`This message expired.`
          : item.state.reason === "link-unavailable"
            ? gt`Link expired, relink`
            : gt`${{ targetLabel }} didn't take this message.`
        : asleep
          ? gt`${{ targetLabel }} didn't wake up`
          : null;
      return (
        <div key={item.command.commandId} className="chat-content-lane py-2">
          <div className="flex flex-col items-end gap-1">
            <div className="max-w-[80%] min-w-0 rounded-2xl bg-message px-3 py-2 text-message-foreground">
              <p className="text-sm break-words whitespace-pre-wrap">
                {item.rawDraftText ?? item.command.text}
              </p>
            </div>
            {problem === null ? (
              <PendingClock targetLabel={targetLabel} onEdit={edit} />
            ) : (
              <p
                role="status"
                className="flex flex-wrap items-center gap-1 pe-1 text-xs text-destructive"
              >
                <span>{problem}</span>
                {canManage && asleep ? (
                  <>
                    <span aria-hidden>·</span>
                    <button
                      type="button"
                      className="rounded-sm underline-offset-2 hover:underline focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                      onClick={() => void retry(target)}
                    >
                      <T>Retry</T>
                    </button>
                  </>
                ) : null}
                {edit ? (
                  <>
                    <span aria-hidden>·</span>
                    <button
                      type="button"
                      className="rounded-sm underline-offset-2 hover:underline focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                      onClick={edit}
                    >
                      <T>Edit</T>
                    </button>
                  </>
                ) : null}
                {canManage && failed && edit === null ? (
                  <>
                    <span aria-hidden>·</span>
                    <button
                      type="button"
                      className="rounded-sm underline-offset-2 hover:underline focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
                      onClick={() => void cancel(target)}
                    >
                      <T>Dismiss</T>
                    </button>
                  </>
                ) : null}
              </p>
            )}
          </div>
        </div>
      );
    });
}
