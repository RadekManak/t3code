import { useAtomValue } from "@effect/atom-react";
import type { WakePresence } from "@t3tools/client-runtime/fork/wake";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { canRestoreWakeRelayItem, type WakeRelayItem } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useEffect, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { sendWake, useKeepAwakeWhileUsed, wakeEnvironment } from "./wakeState.ts";

export function useWakePresence(target: EnvironmentId) {
  return useAtomValue(wakeEnvironment.presenceAtom(target));
}

export function useElapsed(startedAt: DateTime.Utc | null) {
  const [now, setNow] = useState(() => Date.now());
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
export function WakePresenceLine({ presence }: { readonly presence: WakePresence | null }) {
  const m = useMessages();
  const theme = useTheme();
  const elapsed = useElapsed(presence?.state === "waking" ? presence.startedAt : null);
  if (presence === null) return null;
  const color = presence.state === "failed" ? theme.danger : theme.muted;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
      <Icon name="moon" size={11} color={color} />
      <Text fontSize={12} color={color} numberOfLines={1}>
        {presence.state === "asleep"
          ? m(msg("Asleep"))
          : presence.state === "waking"
            ? m(msg`Waking… ${{ elapsed }}`)
            : m(msg("Didn't wake up"))}
      </Text>
    </View>
  );
}

function Link({
  label,
  color,
  onPress,
}: {
  readonly label: string;
  readonly color: string;
  readonly onPress: () => void;
}) {
  return (
    <>
      <Text fontSize={12} color={color}>
        ·
      </Text>
      <Pressable onPress={onPress}>
        <Text fontSize={12} fontWeight="medium" color={color}>
          {label}
        </Text>
      </Pressable>
    </>
  );
}

/** Above the composer: a quiet line saying a send wakes the machine. No banner, no button. */
export function WakeThreadAction({ thread }: { readonly thread: ScopedThreadRef }) {
  const m = useMessages();
  const theme = useTheme();
  const presence = useWakePresence(thread.environmentId);
  const elapsed = useElapsed(presence?.state === "waking" ? presence.startedAt : null);
  useKeepAwakeWhileUsed(thread.environmentId);
  if (presence === null) return null;
  const failed = presence.state === "failed";
  const color = failed ? theme.danger : theme.muted;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingLeft: 4,
        paddingRight: 4,
        paddingBottom: 4,
      }}
    >
      <Icon name="moon" size={12} color={color} />
      <Text fontSize={12} color={color} numberOfLines={1}>
        {presence.state === "asleep"
          ? m(msg("Asleep. Wakes when you send."))
          : presence.state === "waking"
            ? m(msg`Waking… ${{ elapsed }}`)
            : m(msg("Didn't wake up"))}
      </Text>
      {failed ? (
        <Link
          label={m(msg("Retry"))}
          color={color}
          onPress={() => void sendWake(presence.waker.environmentId, thread.environmentId)}
        />
      ) : null}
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
  const m = useMessages();
  const theme = useTheme();
  const [open, setOpen] = useState(false);
  return (
    <View layout={{ alignItems: "flex-end", gap: 4 }}>
      <Pressable
        onPress={() => setOpen(!open)}
        layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}
      >
        <Icon name="clock" size={11} color={theme.muted} />
        <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
          {m(msg({ context: "message not yet sent" })`Pending`)}
        </Text>
      </Pressable>
      {open ? (
        <View
          layout={{ gap: 4, padding: 10, maxWidth: 288 }}
          style={{ background: theme.card, cornerRadius: 12 }}
        >
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg`Waiting for ${{ label }}`)}
          </Text>
          <Text fontSize={12} color={theme.muted}>
            {m(msg("It's waking up and gets this message when it's ready."))}
          </Text>
          {onEdit ? (
            <Pressable
              onPress={() => {
                setOpen(false);
                onEdit();
              }}
              layout={{ alignSelf: "flex-end" }}
            >
              <Text fontSize={12} fontWeight="medium" color={theme.secondary}>
                {m(msg("Edit"))}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** Messages a waker holds for this thread, shown as sent with Pending; only a failure adds a line. */
export function WakePendingRows({
  thread,
  restore,
}: {
  readonly thread: ScopedThreadRef;
  readonly restore: (item: WakeRelayItem) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const rows = useAtomValue(wakeEnvironment.messagesAtom(thread));
  const items = useAtomValue(environmentThreadDetails.timelineVisibleTurnItemsAtom(thread));
  const acknowledged = (messageId: MessageId) =>
    items.some((row) => row.item.type === "user_message" && row.item.messageId === messageId);
  const presence = useWakePresence(thread.environmentId);
  const label =
    useAtomValue(environmentPresentations.presentationAtom(thread.environmentId))?.entry.target
      .label ?? thread.environmentId;
  return rows
    .filter(({ item }) => !acknowledged(item.command.messageId))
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
      const edit =
        canManage && !awaitingSnapshot && (failed || waiting) && canRestoreWakeRelayItem(item)
          ? () => {
              void runAtomCommand(appAtomRegistry, wakeEnvironment.cancel, {
                environmentId,
                input,
              }).then((result) => {
                if (result._tag === "Success") restore(item);
              });
            }
          : null;
      const problem = failed
        ? item.state.reason === "expired"
          ? m(msg("This message expired."))
          : item.state.reason === "link-unavailable"
            ? m(msg("Link expired, relink"))
            : m(msg`${{ label }} didn't take this message.`)
        : asleep
          ? m(msg`${{ label }} didn't wake up`)
          : null;
      return (
        <View key={item.command.messageId} layout={{ gap: 5, alignItems: "flex-end", padding: 8 }}>
          <View
            layout={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: 8 }}
            style={{ background: theme.secondaryFill, cornerRadius: 12 }}
          >
            <Text color={theme.secondaryFillForeground}>
              {item.rawDraftText ?? item.command.text}
            </Text>
          </View>
          {delivered ? null : problem === null ? (
            <PendingNote label={label} onEdit={edit} />
          ) : (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Text fontSize={12} color={theme.danger}>
                {problem}
              </Text>
              {canManage && asleep ? (
                <Link
                  label={m(msg("Retry"))}
                  color={theme.danger}
                  onPress={() =>
                    void runAtomCommand(appAtomRegistry, wakeEnvironment.retry, {
                      environmentId,
                      input,
                    })
                  }
                />
              ) : null}
              {edit ? <Link label={m(msg("Edit"))} color={theme.danger} onPress={edit} /> : null}
              {canManage && failed && edit === null ? (
                <Link
                  label={m(msg("Dismiss"))}
                  color={theme.danger}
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
