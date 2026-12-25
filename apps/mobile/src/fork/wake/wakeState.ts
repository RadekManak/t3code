import { createWakeEnvironmentAtoms } from "@t3tools/client-runtime/fork/wake";

import { connectionAtomRuntime } from "../../connection/runtime";
import { environmentPresentations } from "../../state/presentation";

export const wakeEnvironment = createWakeEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
);
