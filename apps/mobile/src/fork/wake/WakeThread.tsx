import { useAtomValue } from "@effect/atom-react";
import type { WakePresence } from "@t3tools/client-runtime/fork/wake";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { canRestoreWakeRelayItem } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { appAtomRegistry } from "../../state/atom-registry";
import { mergeComposerDraftContent } from "../../state/use-composer-drafts";
import { useKeepAwakeWhileUsed, wakeEnvironment } from "./wakeState";

export function useWakePresence(target: EnvironmentId) {
  return useAtomValue(wakeEnvironment.presenceAtom(target));
}

function useElapsed(startedAt: DateTime.Utc | null) {
  const [now, setNow] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks the waking clock once a second while it shows
  useEffect(() => {
    if (startedAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  if (startedAt === null) return null;
  const seconds = Math.max(0, Math.floor((now - DateTime.toEpochMillis(startedAt)) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Moon and a short state line for a sleeping machine that can be woken; nothing otherwise. */
export function WakePresenceLine({
  presence,
  size = "xs",
}: {
  readonly presence: WakePresence | null;
  readonly size?: "xs" | "sm";
}) {
  const gt = useGT();
  const elapsed = useElapsed(presence?.state === "waking" ? presence.startedAt : null);
  if (presence === null) return null;
  const failed = presence.state === "failed";
  return (
    <View className="flex-row items-center gap-1.5">
      <SymbolView
        name="moon"
        size={size === "xs" ? 11 : 13}
        tintColorClassName={failed ? "accent-danger-foreground" : "accent-icon-muted"}
      />
      <AppText
        className={`shrink ${size === "xs" ? "text-xs" : "text-sm"} ${failed ? "text-danger-foreground" : "text-foreground-muted"}`}
        numberOfLines={1}
      >
        {presence.state === "asleep"
          ? gt`Asleep`
          : presence.state === "waking"
            ? gt`Waking… ${{ elapsed }}`
            : gt`Didn't wake up`}
      </AppText>
    </View>
  );
}

/** Above the composer: a quiet line saying a send wakes the machine. No banner, no button. */
export function WakeThreadAction({ thread }: { readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const presence = useWakePresence(thread.environmentId);
  const elapsed = useElapsed(presence?.state === "waking" ? presence.startedAt : null);
  useKeepAwakeWhileUsed(thread.environmentId);
  if (presence === null) return null;
  const retry = () => {
    void runAtomCommand(
      appAtomRegistry,
      wakeEnvironment.send,
      {
        environmentId: presence.waker.environmentId,
        input: { environmentId: thread.environmentId },
      },
      { reportFailure: false, reportDefect: false },
    );
  };
  return (
    <View className="flex-row items-center gap-1.5 px-4 pb-1">
      <SymbolView
        name="moon"
        size={12}
        tintColorClassName={
          presence.state === "failed" ? "accent-danger-foreground" : "accent-icon-muted"
        }
      />
      {presence.state === "failed" ? (
        <>
          <AppText className="text-xs text-danger-foreground">{gt`Didn't wake up`}</AppText>
          <AppText className="text-xs text-danger-foreground">·</AppText>
          <Pressable accessibilityRole="button" hitSlop={8} onPress={retry}>
            <AppText className="text-xs font-t3-medium text-danger-foreground">{gt`Retry`}</AppText>
          </Pressable>
        </>
      ) : (
        <AppText className="text-xs text-foreground-muted">
          {presence.state === "asleep"
            ? gt`Asleep. Wakes when you send.`
            : gt`Waking… ${{ elapsed }}`}
        </AppText>
      )}
    </View>
  );
}

function PendingNote({
  label,
  onEdit,
}: {
  readonly label: string;
  readonly onEdit: (() => void) | null;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  return (
    <View className="items-end gap-1">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={8}
        onPress={() => setOpen(!open)}
        className="flex-row items-center gap-1"
      >
        <SymbolView name="clock" size={11} tintColorClassName="accent-icon-muted" />
        <AppText className="font-t3-medium text-xs text-foreground-secondary">
          {gt({ context: "message not yet sent" })`Pending`}
        </AppText>
      </Pressable>
      {open ? (
        <View className="max-w-72 gap-1 rounded-xl bg-grouped-card px-3 py-2">
          <AppText className="text-sm font-t3-medium">{gt`Waiting for ${{ label }}`}</AppText>
          <AppText className="text-xs text-foreground-muted">
            {gt`It's waking up and gets this message when it's ready.`}
          </AppText>
          {onEdit ? (
            <Pressable
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => {
                setOpen(false);
                onEdit();
              }}
              className="self-end"
            >
              <AppText className="text-xs font-t3-medium text-foreground-secondary">{gt`Edit`}</AppText>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function FailureLink({ label, onPress }: { readonly label: string; readonly onPress: () => void }) {
  return (
    <>
      <AppText className="text-xs text-danger-foreground">·</AppText>
      <Pressable accessibilityRole="button" hitSlop={8} onPress={onPress}>
        <AppText className="text-xs font-t3-medium text-danger-foreground">{label}</AppText>
      </Pressable>
    </>
  );
}

/** Messages a waker holds for this thread, shown as sent with Pending; only a failure adds a line. */
export function WakePendingRows({
  thread,
  label,
  draftKey,
  acknowledged,
}: {
  readonly thread: ScopedThreadRef;
  readonly label: string;
  readonly draftKey: string;
  readonly acknowledged: ReadonlySet<MessageId>;
}) {
  const gt = useGT();
  const rows = useAtomValue(wakeEnvironment.messagesAtom(thread));
  const presence = useWakePresence(thread.environmentId);
  return rows
    .filter(({ item }) => !acknowledged.has(item.command.messageId))
    .map(({ waker, item, delivered, canManage, awaitingSnapshot }) => {
      const environmentId = waker.environmentId;
      const input = { commandId: item.command.commandId };
      const failed = item.state.type === "failed";
      const waiting = !delivered && item.state.type === "waiting";
      // A wake started since, from anywhere, outranks the window this message saw end.
      const asleep =
        waiting &&
        presence?.state !== "waking" &&
        (item.wakeWindowEndedAt !== null || presence?.state === "failed");
      const text = item.rawDraftText ?? item.command.text;
      const edit =
        canManage && !awaitingSnapshot && (failed || waiting) && canRestoreWakeRelayItem(item)
          ? () => {
              void runAtomCommand(appAtomRegistry, wakeEnvironment.cancel, {
                environmentId,
                input,
              }).then((result) => {
                if (result._tag === "Success")
                  void mergeComposerDraftContent(draftKey, {
                    text,
                    context: item.command.context,
                    attachments: [],
                  });
              });
            }
          : null;
      const problem = failed
        ? item.state.reason === "expired"
          ? gt`This message expired.`
          : item.state.reason === "link-unavailable"
            ? gt`Link expired, relink`
            : gt`${{ label }} didn't take this message.`
        : asleep
          ? gt`${{ label }} didn't wake up`
          : null;
      return (
        <View key={item.command.messageId} className="my-2 items-end gap-1 px-3">
          <AppText className="rounded-xl bg-secondary px-3 py-2">{text}</AppText>
          {delivered ? null : problem === null ? (
            <PendingNote label={label} onEdit={edit} />
          ) : (
            <View className="flex-row flex-wrap items-center justify-end gap-1">
              <AppText className="text-xs text-danger-foreground">{problem}</AppText>
              {canManage && asleep ? (
                <FailureLink
                  label={gt`Retry`}
                  onPress={() =>
                    void runAtomCommand(appAtomRegistry, wakeEnvironment.retry, {
                      environmentId,
                      input,
                    })
                  }
                />
              ) : null}
              {edit ? <FailureLink label={gt`Edit`} onPress={edit} /> : null}
              {canManage && failed && edit === null ? (
                <FailureLink
                  label={gt`Dismiss`}
                  onPress={() =>
                    void runAtomCommand(appAtomRegistry, wakeEnvironment.cancel, {
                      environmentId,
                      input,
                    })
                  }
                />
              ) : null}
            </View>
          )}
        </View>
      );
    });
}
