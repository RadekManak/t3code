import { useAtomValue } from "@effect/atom-react";
import { createThreadCostAtoms, threadCostRevision } from "@t3tools/client-runtime/fork/threadCost";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../../connection/runtime";
import { useEnvironmentQuery } from "../../state/query";
import { environmentThreadShells } from "../../state/threads";

const forkThreadCost = createThreadCostAtoms(connectionAtomRuntime);

const EMPTY_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("fork-thread-cost:empty-shell"),
);

const shellRevision = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : threadCostRevision(shell);

/** Changes only when a run starts or settles, so streaming never refetches a cost. */
export function useThreadCostRevision(ref: ScopedThreadRef | null): string | null {
  return useAtomValue(
    ref === null ? EMPTY_SHELL_ATOM : environmentThreadShells.threadShellAtom(ref),
    shellRevision,
  );
}

export function useThreadCostDetail(ref: ScopedThreadRef | null, enabled = true) {
  const revision = useThreadCostRevision(ref);
  return useEnvironmentQuery(
    enabled && ref !== null && revision !== null
      ? forkThreadCost.detail({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, revision },
        })
      : null,
  ).data;
}

export function useThreadCostSummary(ref: ScopedThreadRef, revision: string, enabled = true) {
  return useEnvironmentQuery(
    enabled
      ? forkThreadCost.summary({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, revision },
        })
      : null,
  ).data;
}
