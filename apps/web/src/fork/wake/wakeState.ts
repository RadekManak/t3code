import { useAtomSet, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import {
  createWakeEnvironmentAtoms,
  KEEP_AWAKE_RENEW_MS,
  keepAwakeLeaseId,
  noteInteraction,
  usedRecently,
} from "@t3tools/client-runtime/fork/wake";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useId } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentPresentations } from "~/state/presentation";

export const wakeEnvironment = createWakeEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

// Every client keeps reconnecting to a waking machine, whatever is on screen.
appAtomRegistry.mount(wakeEnvironment.watchAtom);

const listenForUse = (target: Window) => {
  const note = () => noteInteraction();
  const types = ["pointerdown", "keydown", "wheel"] as const;
  for (const type of types) target.addEventListener(type, note, { capture: true, passive: true });
  return () => {
    for (const type of types) target.removeEventListener(type, note, { capture: true });
  };
};
if (typeof window !== "undefined") listenForUse(window);
const inUse = (view: Window) => view.document.visibilityState === "visible" && usedRecently();

/**
 * Keeps `ids` awake while `active` and someone is using `view` while it is visible: each machine
 * holds a lease renewed on a timer and lets go about a minute after the last renewal.
 */
export function useKeepAwakeLease(
  ids: readonly EnvironmentId[],
  active: boolean,
  view: Window = window,
) {
  const leaseId = keepAwakeLeaseId(useId());
  const key = active ? ids.join(",") : "";
  const leasable = useAtomValue(wakeEnvironment.leasableAtom(key));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- renews a lease on remote machines on a timer and releases it when this view goes
  useEffect(() => {
    if (key === "") return;
    const timer = setInterval(() => {
      if (inUse(view)) wakeEnvironment.leaseAll(appAtomRegistry, key, leaseId, false);
    }, KEEP_AWAKE_RENEW_MS);
    return () => {
      clearInterval(timer);
      wakeEnvironment.leaseAll(appAtomRegistry, key, leaseId, true);
    };
  }, [key, leaseId, view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leases a machine the moment it connects instead of at the next renewal
  useEffect(() => {
    if (leasable !== "" && inUse(view))
      wakeEnvironment.leaseAll(appAtomRegistry, leasable, leaseId, false);
  }, [leasable, leaseId, view]);
}

/** Holds the machine of a thread on screen while someone uses its window, and only that machine. */
export function useKeepAwakeWhileUsed(environmentId: EnvironmentId, active: boolean, view: Window) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a pop-out's input lands on its own window, which the app-wide listeners do not see
  useEffect(() => (view === window ? undefined : listenForUse(view)), [view]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- showing a thread is use, even before the first input registers
  useEffect(() => {
    if (active) noteInteraction();
  }, [active]);
  useKeepAwakeLease([environmentId], active, view);
}

export const useWakeChoice = (id: EnvironmentId) => useAtomValue(wakeEnvironment.choiceAtom(id));
export const wakeSettingsAnchor = (waker: EnvironmentId, target: EnvironmentId) =>
  `wake-${encodeURIComponent(waker)}-${encodeURIComponent(target)}`;

/** The machine whose wake settings are open from a list row, so a row's "Details" can open them. */
export const wakeSettingsOpenAtom = Atom.make<EnvironmentId | null>(null).pipe(Atom.keepAlive);
export const useOpenWakeSettings = () => useAtomSet(wakeSettingsOpenAtom);
export const useSleepingEnvironments = () => useAtomValue(wakeEnvironment.sleepingAtom);
