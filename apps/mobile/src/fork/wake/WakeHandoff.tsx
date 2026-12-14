import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react-native";
import { type ReactNode, useEffect } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { appAtomRegistry } from "../../state/atom-registry";
import { useWakePresence, WakePresenceLine } from "./WakeThread";
import { useKeepAwakeLease, wakeEnvironment } from "./wakeState";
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
    void runAtomCommand(
      appAtomRegistry,
      wakeEnvironment.send,
      { environmentId: presence.waker.environmentId, input: { environmentId: target } },
      { reportFailure: false, reportDefect: false },
    );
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
  const gt = useGT();
  const presence = useWakePresence(target);
  const failed = !ready && refusal === null && presence?.state === "failed";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- entering the step counts as use, so the lease starts at once
  useEffect(() => noteInteraction(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the target answering counts as use, so the lease covers the move
  useEffect(() => {
    if (ready) noteInteraction();
  }, [ready]);
  useKeepAwakeLease([source, target], !failed && refusal === null);
  const settled = ready || failed || refusal !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the source again until the waking machine answers it
  useEffect(() => {
    if (settled) return;
    const timer = setInterval(refresh, 5_000);
    return () => clearInterval(timer);
  }, [settled, refresh]);
  const failureDetail = presence?.state === "failed" ? presence.failure?.detail : undefined;
  return (
    <View className="gap-3 pt-2">
      <Text className="text-lg font-t3-bold text-foreground">
        {gt`Continue on ${{ machine: label }}`}
      </Text>
      {ready ? (
        children
      ) : refusal !== null ? (
        <View accessibilityRole="alert" className="gap-1">
          <Text className="text-sm font-t3-medium text-foreground">
            {gt`${{ machine: label }} is awake but can't take this thread`}
          </Text>
          <Text className="text-sm text-foreground-muted">{refusal}</Text>
        </View>
      ) : failed ? (
        <View accessibilityRole="alert" className="gap-1">
          <Text className="text-sm font-t3-medium text-danger-foreground">
            {gt`${{ machine: label }} didn't wake up`}
          </Text>
          <Text className="text-sm text-foreground-muted">
            {failureDetail ?? gt`It didn't answer within 3 minutes.`}
          </Text>
          <Button size="compact" label={gt`Retry`} onPress={() => wakeMachine(target)} />
        </View>
      ) : (
        <View className="flex-row items-start gap-3">
          <AppActivityIndicator colorClassName="accent-foreground-muted" />
          <View className="min-w-0 flex-1 gap-1">
            <Text className="text-sm font-t3-medium text-foreground">
              {gt`Waking ${{ machine: label }}`}
            </Text>
            <Text className="text-sm text-foreground-muted">
              {gt`Its projects show up here when it's ready. You can close this; it keeps waking.`}
            </Text>
            <WakePresenceLine presence={presence} />
          </View>
        </View>
      )}
      <View className="flex-row items-center justify-between gap-2 pt-2">
        <Button size="compact" tone="text" icon="chevron.left" label={gt`Back`} onPress={onBack} />
        {ready ? null : (
          <Button
            size="compact"
            tone="primary"
            label={gt`Move thread`}
            disabled
            onPress={() => {}}
          />
        )}
      </View>
    </View>
  );
}
