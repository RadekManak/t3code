import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useEffect } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useWakePresence, WakePresenceLine } from "./WakeThread.tsx";
import { sendWake, useKeepAwakeLease, wakeEnvironment } from "./wakeState.ts";
import { noteInteraction } from "@t3tools/client-runtime/fork/wake";

/** Wakeable machines the source cannot reach yet; selecting one never wakes it. */
export function useAsleepHandoffTargets(ids: readonly EnvironmentId[]) {
  const sleeping = useAtomValue(wakeEnvironment.sleepingAtom);
  return new Set(ids.filter((id) => sleeping.has(id)));
}

export function AsleepOptionLabel({ target }: { readonly target: EnvironmentId }) {
  return <WakePresenceLine presence={useWakePresence(target)} />;
}

/** Sends a wake to `target` through whichever online machine wakes it, unless one is under way. */
export function wakeMachine(target: EnvironmentId) {
  const presence = appAtomRegistry.get(wakeEnvironment.presenceAtom(target));
  if (presence !== null && presence.state !== "waking")
    void sendWake(presence.waker.environmentId, target);
}

/**
 * The second step of moving a thread to a sleeping machine: it waits for the machine, then shows
 * the usual project choice and move button. Back and closing the sheet leave the wake running.
 */
export function WakeHandoffStep({
  source,
  target,
  label,
  ready,
  refusal,
  refresh,
  children,
  onBack,
}: {
  readonly source: EnvironmentId;
  readonly target: EnvironmentId;
  readonly label: string;
  readonly ready: boolean;
  /** Why the woken machine will not take the thread, once it answers with a refusal. */
  readonly refusal: string | null;
  readonly refresh: () => void;
  readonly children: ReactNode;
  readonly onBack: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const presence = useWakePresence(target);
  const failed = !ready && refusal === null && presence?.state === "failed";
  useEffect(() => noteInteraction(), []);
  useEffect(() => {
    if (ready) noteInteraction();
  }, [ready]);
  useKeepAwakeLease([source, target], !failed && refusal === null);
  const settled = ready || failed || refusal !== null;
  useEffect(() => {
    if (settled) return;
    const timer = setInterval(refresh, 5_000);
    return () => clearInterval(timer);
  }, [settled, refresh]);
  const failureDetail = presence?.state === "failed" ? presence.failure?.detail : undefined;
  return (
    <View layout={{ gap: 12 }}>
      <Text fontSize={18} fontWeight="bold" color={theme.foreground}>
        {m(msg`Continue on ${{ machine: label }}`)}
      </Text>
      {ready ? (
        children
      ) : refusal !== null ? (
        <View layout={{ gap: 4 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg`${{ machine: label }} is awake but can't take this thread`)}
          </Text>
          <Text fontSize={14} color={theme.muted}>
            {refusal}
          </Text>
        </View>
      ) : failed ? (
        <View layout={{ gap: 4 }}>
          <Text fontSize={14} fontWeight="medium" color={theme.danger}>
            {m(msg`${{ machine: label }} didn't wake up`)}
          </Text>
          <Text fontSize={14} color={theme.muted}>
            {failureDetail ?? m(msg("It didn't answer within 3 minutes."))}
          </Text>
          <Button compact label={m(msg("Retry"))} onPress={() => wakeMachine(target)} />
        </View>
      ) : (
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
          <ActivityIndicator />
          <View layout={{ flex: 1, gap: 4 }}>
            <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
              {m(msg`Waking ${{ machine: label }}`)}
            </Text>
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(
                msg(
                  "Its projects show up here when it's ready. You can close this; it keeps waking.",
                ),
              )}
            </Text>
            <WakePresenceLine presence={presence} />
          </View>
        </View>
      )}
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Button compact tone="text" icon="chevron.left" label={m(msg("Back"))} onPress={onBack} />
        {ready ? null : (
          <Button
            compact
            tone="primary"
            label={m(msg("Move thread"))}
            disabled
            onPress={() => {}}
          />
        )}
      </View>
    </View>
  );
}
