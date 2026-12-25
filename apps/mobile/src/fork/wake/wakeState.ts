import { useAtomValue } from "@effect/atom-react";
import {
  createWakeEnvironmentAtoms,
  KEEP_AWAKE_RENEW_MS,
  keepAwakeLeaseId,
  noteInteraction,
  usedRecently,
} from "@t3tools/client-runtime/fork/wake";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useIsFocused } from "@react-navigation/native";
import { use, useEffect, useId } from "react";
import { AppState } from "react-native";

import { connectionAtomRuntime } from "../../connection/runtime";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";

export const wakeEnvironment = createWakeEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

appAtomRegistry.mount(wakeEnvironment.watchAtom);

/** The app root reports each touch here; opening the app counts as use too. */
export const noteWakeTouch = () => noteInteraction();
AppState.addEventListener("change", (state) => {
  if (state === "active") noteInteraction();
});
const activeAndUsed = () => AppState.currentState === "active" && usedRecently();

/**
 * Keeps `ids` awake while `active` and someone is using the app in the foreground: each machine
 * holds a lease renewed on a timer and lets go about a minute after the last renewal.
 */
export function useKeepAwakeLease(ids: readonly EnvironmentId[], active: boolean) {
  const leaseId = keepAwakeLeaseId(useId());
  const key = active ? ids.join(",") : "";
  const leasable = useAtomValue(wakeEnvironment.leasableAtom(key));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- renews a lease on remote machines on a timer and releases it when this view goes
  useEffect(() => {
    if (key === "") return;
    const timer = setInterval(() => {
      if (activeAndUsed()) wakeEnvironment.leaseAll(appAtomRegistry, key, leaseId, false);
    }, KEEP_AWAKE_RENEW_MS);
    return () => {
      clearInterval(timer);
      wakeEnvironment.leaseAll(appAtomRegistry, key, leaseId, true);
    };
  }, [key, leaseId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leases a machine the moment it connects instead of at the next renewal
  useEffect(() => {
    if (leasable !== "" && activeAndUsed())
      wakeEnvironment.leaseAll(appAtomRegistry, leasable, leaseId, false);
  }, [leasable, leaseId]);
}

/** Holds the machine of the focused thread while someone uses the app, and only that machine. */
export function useKeepAwakeWhileUsed(environmentId: EnvironmentId) {
  // A workspace tab stays mounted and focused while another tab is shown.
  const focused = useIsFocused() && (use(NativeWorkspaceTabActivityContext)?.active ?? true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- showing a thread is use, even before the first touch registers
  useEffect(() => {
    if (focused) noteInteraction();
  }, [focused]);
  useKeepAwakeLease([environmentId], focused);
}
