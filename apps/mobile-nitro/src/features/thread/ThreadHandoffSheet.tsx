<<<<<<< upstream v0.1.19-nightly.20270102.7185 (7a63e5940f72) with the carries before 606336b816ab
import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
||||||| parent of 606336b816ab
import { useAtomValue } from "@effect/atom-react";
=======
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
>>>>>>> 606336b816ab fork: wake sleeping machines and deliver messages to them
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { threadHandoffEnvironment } from "../../state/peerLinks.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { threadHasUnsentAtom } from "../../state/threadOutbox.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic } from "../../ui/uikit.ts";
import { useHandoffProject } from "./useHandoffProject.tsx";
import {
  AsleepOptionLabel,
  useAsleepHandoffTargets,
  wakeMachine,
  WakeHandoffStep,
} from "../../fork/wake/WakeHandoff.tsx";

/**
 * apps/mobile's ThreadHandoffSheet: lists the linked machines a thread can move to.
 * Picking one starts the move and closes the sheet; the thread's own notice shows progress.
 */
export function ThreadHandoffSheet() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["ThreadHandoff"];
  const { environmentId, threadId } = params;
  const targetsAtom = threadHandoffEnvironment.options({ environmentId, input: { threadId } });
  const targets = useAtomValue(targetsAtom);
  const refreshTargets = useAtomRefresh(targetsAtom);
  const targetsData = AsyncResult.getOrElse(targets, () => null);
  const targetsError =
    targets._tag === "Failure"
      ? (errorDisplayMessage(Cause.squash(targets.cause), m) ??
        m(msg("Could not load linked machines.")))
      : null;
  const [picked, setPicked] = useState<EnvironmentId>();
  const [starting, setStarting] = useState<EnvironmentId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const outboxWaiting = useAtomValue(
    threadHasUnsentAtom(scopedThreadKey({ environmentId, threadId })),
  );

  const choose = async (target: EnvironmentId, projectId?: ProjectId) => {
    impactHaptic();
    setStarting(target);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadHandoffEnvironment.start,
      {
        environmentId,
        input: {
          threadId,
          environmentId: target,
          ...(projectId === undefined ? {} : { projectId }),
        },
      },
      { reportFailure: false },
    );
    setStarting(null);
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    setError(failure instanceof Error ? failure.message : mNow(msg("Could not move the thread.")));
  };

  const options = targetsData?.options ?? [];
  const asleep = useAsleepHandoffTargets(
    // The server lists a target it can wake with no reason; any reason is a real refusal.
    options.flatMap((option) =>
      option.projectId === null && !option.projectSelectionRequired && option.reason === null
        ? [option.environmentId]
        : [],
    ),
  );
  const [waking, setWaking] = useState<EnvironmentId | null>(null);
  const wakingOption = options.find((option) => option.environmentId === waking);
  const wakingReady =
    wakingOption !== undefined &&
    (wakingOption.projectId !== null || wakingOption.projectSelectionRequired === true);
  const chosen = options.find((option) => option.environmentId === picked);
  const needsProject =
    chosen?.projectSelectionRequired === true && (waking === null || wakingReady);
  const project = useHandoffProject(
    { environmentId, threadId },
    picked,
    needsProject,
    starting !== null || outboxWaiting,
    chosen?.projectChoices,
  );

  const moveButton =
    needsProject && picked !== undefined && (project.clone || project.projectId) ? (
      <Button
        label={project.clone ? m(msg("Add project and move")) : m(msg("Move"))}
        tone="primary"
        fullWidth
        disabled={starting !== null || outboxWaiting}
        onPress={() => {
          if (project.clone) project.clone();
          else void choose(picked, project.projectId);
        }}
      />
    ) : null;

  if (waking !== null)
    return (
      <ScrollPage
        gap={16}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={20}
        background={theme.sheet}
      >
        <WakeHandoffStep
          source={environmentId}
          target={waking}
          label={wakingOption?.label ?? waking}
          ready={wakingReady}
          refusal={wakingOption?.reason ?? null}
          refresh={refreshTargets}
          onBack={() => setWaking(null)}
        >
          {wakingOption?.projectSelectionRequired === true ? (
            <>
              {project.picker}
              {moveButton}
            </>
          ) : (
            <Button
              label={
                starting === waking
                  ? m(msg`Moving to ${{ machine: wakingOption?.label ?? waking }}…`)
                  : m(msg`Move to ${{ machine: wakingOption?.label ?? waking }}`)
              }
              tone="primary"
              fullWidth
              disabled={starting !== null || outboxWaiting}
              onPress={() => void choose(waking)}
            />
          )}
        </WakeHandoffStep>
        {error === null ? null : (
          <Text fontSize={14} color={theme.danger}>
            {error}
          </Text>
        )}
      </ScrollPage>
    );

  return (
    <ScrollPage
      gap={16}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      <Text fontSize={14} lineHeight={20} color={theme.secondary}>
        {m(
          msg(
            "The thread moves with its conversation and its code, including commits you have not pushed and uncommitted changes. This copy becomes read-only.",
          ),
        )}
      </Text>
      {outboxWaiting ? (
        <Text fontSize={14} color={theme.danger}>
          {m(msg("A message is still waiting to send from this device. Send or discard it first."))}
        </Text>
      ) : null}
      {targetsData === null ? (
        <Text fontSize={14} color={theme.muted}>
          {targetsError ?? m(msg("Asking linked machines…"))}
        </Text>
      ) : options.length === 0 ? (
        <Text fontSize={14} color={theme.muted}>
          {m(msg("This machine has no linked machines. Link one in Settings on desktop or web."))}
        </Text>
      ) : (
        <GroupedSection>
          {options.map((option) => {
            const disabled =
              (option.reason !== null && !option.projectSelectionRequired) ||
              starting !== null ||
              outboxWaiting;
            const selected = picked === option.environmentId;
            return (
              <Pressable
                key={option.environmentId}
                onPress={() => {
                  if (disabled) return;
                  if (option.projectSelectionRequired || asleep.has(option.environmentId))
                    setPicked(option.environmentId);
                  else void choose(option.environmentId);
                }}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 54,
                  paddingLeft: 16,
                  paddingRight: 16,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
                style={{ opacity: disabled ? 0.5 : 1 }}
              >
                <View layout={{ flex: 1, gap: 2 }}>
                  <Text fontSize={16} fontWeight="bold" color={theme.foreground}>
                    {starting === option.environmentId
                      ? m(msg`Moving to ${{ machine: option.label }}…`)
                      : option.label}
                  </Text>
                  {asleep.has(option.environmentId) ? (
                    <AsleepOptionLabel target={option.environmentId} />
                  ) : option.reason === null ? null : (
                    <Text fontSize={12} color={theme.muted}>
                      {option.reason}
                    </Text>
                  )}
                </View>
                {selected ? <Icon name="checkmark" size={16} color={theme.primary} /> : null}
              </Pressable>
            );
          })}
        </GroupedSection>
      )}
      {project.picker}
      {moveButton}
      {picked !== undefined && asleep.has(picked) ? (
        <Button
          label={m(msg("Continue"))}
          tone="primary"
          fullWidth
          disabled={outboxWaiting}
          onPress={() => {
            setWaking(picked);
            wakeMachine(picked);
          }}
        />
      ) : null}
      {error === null ? null : (
        <Text fontSize={14} color={theme.danger}>
          {error}
        </Text>
      )}
    </ScrollPage>
  );
}
