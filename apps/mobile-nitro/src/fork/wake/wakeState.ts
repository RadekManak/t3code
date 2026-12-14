import { useAtomValue } from "@effect/atom-react";
import {
  createWakeEnvironmentAtoms,
  KEEP_AWAKE_RENEW_MS,
  keepAwakeLeaseId,
  noteInteraction,
  usedRecently,
} from "@t3tools/client-runtime/fork/wake";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useId } from "react";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";

export const wakeEnvironment = createWakeEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

appAtomRegistry.mount(wakeEnvironment.watchAtom);

// Nitro has no app-wide touch hook: opening the app, opening a thread and typing count as use.
export const noteWakeUse = () => noteInteraction();
onAppStateChange((state) => {
  if (state === "active") noteInteraction();
});
const activeAndUsed = () => currentAppState() === "active" && usedRecently();

/**
 * Keeps `ids` awake while `active` and someone is using the app in the foreground: each machine
 * holds a lease renewed on a timer and lets go about a minute after the last renewal.
 */
export function useKeepAwakeLease(ids: readonly EnvironmentId[], active: boolean) {
  const leaseId = keepAwakeLeaseId(useId());
  const key = active ? ids.join(",") : "";
  const leasable = useAtomValue(wakeEnvironment.leasableAtom(key));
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
  useEffect(() => {
    if (leasable !== "" && activeAndUsed())
      wakeEnvironment.leaseAll(appAtomRegistry, leasable, leaseId, false);
  }, [leasable, leaseId]);
}

/** Holds the machine of the focused thread while someone uses the app, and only that machine. */
export function useKeepAwakeWhileUsed(environmentId: EnvironmentId) {
  const focused = useIsFocused();
  useEffect(() => {
    if (focused) noteInteraction();
  }, [focused]);
  useKeepAwakeLease([environmentId], focused);
}

export function sendWake(waker: EnvironmentId, target: EnvironmentId) {
  return runAtomCommand(
    appAtomRegistry,
    wakeEnvironment.send,
    {
      environmentId: waker,
      input: { environmentId: target },
    },
    { reportFailure: false, reportDefect: false },
  );
}

export function waitForWake(waker: EnvironmentId, target: EnvironmentId): Promise<boolean> {
  const phase = environmentPresentations.connectionPhaseAtom(target);
  if (appAtomRegistry.get(phase) === "connected") return Promise.resolve(true);
  return new Promise((resolve) => {
    const settle = (ready: boolean) => {
      clearTimeout(deadline);
      stop();
      resolve(ready);
    };
    const stop = appAtomRegistry.subscribe(phase, (state) => {
      if (state === "connected") settle(true);
    });
    const deadline = setTimeout(() => settle(false), 180_000);
    void sendWake(waker, target).then((result) => {
      if (result._tag === "Failure") settle(false);
    });
  });
}
