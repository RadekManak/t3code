import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { appAtomRegistry } from "../../state/registry.ts";
import { createWakeEnvironmentAtoms } from "@t3tools/client-runtime/fork/wake";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { environmentPresentations } from "../../state/environments.ts";

export const wakeEnvironment = createWakeEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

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
    const deadline = setTimeout(() => settle(false), 60_000);
    void sendWake(waker, target).then((result) => {
      if (result._tag === "Failure") settle(false);
    });
  });
}
