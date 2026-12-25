import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { canRestoreWakeRelayItem } from "@t3tools/contracts/rpc";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { appAtomRegistry } from "../../state/atom-registry";
import { mergeComposerDraftContent } from "../../state/use-composer-drafts";
import { wakeEnvironment } from "./wakeState";

export function WakeThreadAction({ thread }: { readonly thread: ScopedThreadRef }) {
  const gt = useGT();
  const { waker } = useAtomValue(wakeEnvironment.choiceAtom(thread.environmentId));
  const [status, setStatus] = useState<"sending" | "sent" | "failed" | null>(null);
  if (waker === null) return null;
  return (
    <View className="flex-row items-center justify-between gap-2 rounded-xl bg-surface px-3 py-1">
      <AppText className="flex-1 text-sm">
        {status === "sent"
          ? gt`Wake signal sent via ${{ waker: waker.label }}.`
          : status === "failed"
            ? gt`The wake signal could not be sent.`
            : gt`This environment is offline.`}
      </AppText>
      <Button
        size="compact"
        label={
          status === "sending" ? gt`Waking…` : gt({ context: "wake a computer from sleep" })`Wake`
        }
        disabled={status === "sending"}
        onPress={() => {
          setStatus("sending");
          void runAtomCommand(
            appAtomRegistry,
            wakeEnvironment.send,
            {
              environmentId: waker.environmentId,
              input: { environmentId: thread.environmentId },
            },
            { reportFailure: false, reportDefect: false },
          ).then((result) => setStatus(result._tag === "Success" ? "sent" : "failed"));
        }}
      />
    </View>
  );
}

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
  return rows
    .filter(({ item }) => !acknowledged.has(item.command.messageId))
    .map(({ waker, item, delivered, canManage, awaitingSnapshot }) => {
      const environmentId = waker.environmentId;
      const input = { commandId: item.command.commandId };
      const failure = item.state.type === "failed";
      const expired = failure && item.state.reason === "expired";
      const text = item.rawDraftText ?? item.command.text;
      return (
        <View key={item.command.messageId} className="my-2 items-end gap-1 px-3">
          <AppText className="rounded-xl bg-secondary px-3 py-2">{text}</AppText>
          <AppText className="text-sm text-muted-foreground">
            {delivered
              ? gt`Delivered`
              : expired
                ? gt`This message expired.`
                : failure
                  ? gt`The waker could not deliver this message.`
                  : item.wakeWindowEndedAt
                    ? gt`Not awake yet`
                    : gt`Waking ${{ environment: label }}… via ${{ waker: waker.label }}`}
          </AppText>
          {!delivered && canManage && !awaitingSnapshot ? (
            <View className="flex-row gap-2">
              {!expired &&
              item.state.type !== "delivering" &&
              (item.wakeWindowEndedAt || failure) ? (
                <Button
                  size="compact"
                  label={gt`Wake again`}
                  onPress={() => {
                    void runAtomCommand(appAtomRegistry, wakeEnvironment.retry, {
                      environmentId,
                      input,
                    });
                  }}
                />
              ) : null}
              {canRestoreWakeRelayItem(item) ? (
                <Button
                  size="compact"
                  label={gt`Restore to draft`}
                  onPress={() => {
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
                  }}
                />
              ) : null}
              {failure ? (
                <Button
                  size="compact"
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
          ) : null}
        </View>
      );
    });
}
