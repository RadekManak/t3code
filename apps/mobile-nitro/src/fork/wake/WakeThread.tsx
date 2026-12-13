import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { canRestoreWakeRelayItem, type WakeRelayItem } from "@t3tools/contracts/rpc";
import { msg } from "gt-i18n";
import { View, Text } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadDetails } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { sendWake, wakeEnvironment } from "./wakeState.ts";

export function WakeThreadAction({ thread }: { readonly thread: ScopedThreadRef }) {
  const m = useMessages();
  const theme = useTheme();
  const { waker } = useAtomValue(wakeEnvironment.choiceAtom(thread.environmentId));
  const [status, setStatus] = useState<"sending" | "sent" | "failed" | null>(null);
  if (waker === null) return null;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Text color={theme.muted} layout={{ flex: 1 }}>
        {status === "sent"
          ? m(msg`Wake signal sent via ${{ waker: waker.label }}.`)
          : status === "failed"
            ? m(msg("The wake signal could not be sent."))
            : m(msg("This environment is offline."))}
      </Text>
      <Button
        compact
        label={
          status === "sending"
            ? m(msg("Waking…"))
            : m(msg({ context: "wake a computer from sleep" })`Wake`)
        }
        disabled={status === "sending"}
        onPress={() => {
          setStatus("sending");
          void sendWake(waker.environmentId, thread.environmentId).then((result) =>
            setStatus(result._tag === "Success" ? "sent" : "failed"),
          );
        }}
      />
    </View>
  );
}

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
  const label =
    useAtomValue(environmentPresentations.presentationAtom(thread.environmentId))?.entry.target
      .label ?? thread.environmentId;
  return rows
    .filter(({ item }) => !acknowledged(item.command.messageId))
    .map(({ waker, item, delivered, canManage, awaitingSnapshot }) => {
      const environmentId = waker.environmentId;
      const input = { commandId: item.command.commandId };
      const failure = item.state.type === "failed";
      const expired = failure && item.state.reason === "expired";
      return (
        <View key={item.command.messageId} layout={{ gap: 5, alignItems: "flex-end", padding: 8 }}>
          <Text color={theme.foreground}>{item.rawDraftText ?? item.command.text}</Text>
          <Text color={theme.muted}>
            {delivered
              ? m(msg("Delivered"))
              : expired
                ? m(msg("This message expired."))
                : failure
                  ? m(msg("The waker could not deliver this message."))
                  : item.wakeWindowEndedAt
                    ? m(msg("Not awake yet"))
                    : m(msg`Waking ${{ environment: label }}… via ${{ waker: waker.label }}`)}
          </Text>
          {!delivered && canManage && !awaitingSnapshot ? (
            <View layout={{ flexDirection: "row", gap: 6 }}>
              {!expired &&
              item.state.type !== "delivering" &&
              (item.wakeWindowEndedAt || failure) ? (
                <Button
                  compact
                  label={m(msg("Wake again"))}
                  onPress={() => {
                    void runAtomCommand(appAtomRegistry, wakeEnvironment.retry, {
                      environmentId,
                      input,
                    });
                  }}
                />
              ) : null}
              {failure ? (
                <Button
                  compact
                  label={m(msg("Dismiss"))}
                  onPress={() =>
                    void runAtomCommand(appAtomRegistry, wakeEnvironment.cancel, {
                      environmentId,
                      input,
                    })
                  }
                />
              ) : null}
              {canRestoreWakeRelayItem(item) ? (
                <Button
                  compact
                  label={m(msg("Restore to draft"))}
                  onPress={() => {
                    void runAtomCommand(appAtomRegistry, wakeEnvironment.cancel, {
                      environmentId,
                      input,
                    }).then((result) => {
                      if (result._tag === "Success") restore(item);
                    });
                  }}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      );
    });
}
