import { useAtomValue } from "@effect/atom-react";
import { createWakeEnvironmentAtoms } from "@t3tools/client-runtime/fork/wake";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { connectionAtomRuntime } from "~/connection/runtime";
import { environmentPresentations } from "~/state/presentation";

export const wakeEnvironment = createWakeEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);

export const useWakeChoice = (id: EnvironmentId) => useAtomValue(wakeEnvironment.choiceAtom(id));
export const wakeSettingsAnchor = (waker: EnvironmentId, target: EnvironmentId) =>
  `wake-${encodeURIComponent(waker)}-${encodeURIComponent(target)}`;
