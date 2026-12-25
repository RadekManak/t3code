import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { MoonIcon } from "lucide-react";
import { type ReactNode, useEffect } from "react";

import { Button } from "~/components/ui/button";
import { DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "~/components/ui/dialog";
import { Spinner } from "~/components/ui/spinner";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useAtomCommand } from "~/state/use-atom-command";
import { useElapsed, useWakePresence } from "./WakePresence";
import { useKeepAwakeLease, wakeEnvironment } from "./wakeState";
import { noteInteraction } from "@t3tools/client-runtime/fork/wake";

/** Wakeable machines the source cannot reach yet; selecting one never wakes it. */
export function useAsleepHandoffTargets(ids: readonly EnvironmentId[]) {
  const sleeping = useAtomValue(wakeEnvironment.sleepingAtom);
  return new Set(ids.filter((id) => sleeping.has(id)));
}

export function AsleepOptionLabel() {
  return (
    <span className="flex items-center gap-1 text-xs text-muted-foreground">
      <MoonIcon aria-hidden className="size-3" />
      <T>Asleep</T>
    </span>
  );
}

function WakingElapsed({
  since,
}: {
  readonly since: NonNullable<Parameters<typeof useElapsed>[0]>;
}) {
  return <span className="tabular-nums">{useElapsed(since)}</span>;
}

/**
 * The second step of moving a thread to a sleeping machine: it waits for the machine, then shows
 * the usual project choice and move button. Back, Cancel and closing leave the wake running.
 */
export function WakeHandoffStep({
  source,
  target,
  label,
  ready,
  refusal,
  refresh,
  picker,
  moveButton,
  onBack,
  onCancel,
}: {
  readonly source: EnvironmentId;
  readonly target: EnvironmentId;
  readonly label: string;
  readonly ready: boolean;
  /** Why the woken machine will not take the thread, once it answers with a refusal. */
  readonly refusal: string | null;
  /** Asks the source again which machines it can reach. */
  readonly refresh: () => void;
  readonly picker: ReactNode;
  readonly moveButton: ReactNode;
  readonly onBack: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const presence = useWakePresence(target);
  const send = useAtomCommand(wakeEnvironment.send, { reportFailure: false, reportDefect: false });
  const failed = !ready && refusal === null && presence?.state === "failed";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- entering the step counts as use, so the lease starts at once
  useEffect(() => noteInteraction(), []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the target answering counts as use, so the lease covers the move
  useEffect(() => {
    if (ready) noteInteraction();
  }, [ready]);
  useKeepAwakeLease([source, target], !failed && refusal === null, useOwnerWindow());
  const settled = ready || failed || refusal !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the source again until the waking machine answers it
  useEffect(() => {
    if (settled) return;
    const timer = setInterval(refresh, 5_000);
    return () => clearInterval(timer);
  }, [settled, refresh]);
  const failureDetail = presence?.state === "failed" ? presence.failure?.detail : undefined;
  const retry = () => {
    if (presence !== null)
      void send({ environmentId: presence.waker.environmentId, input: { environmentId: target } });
  };
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Continue on ${{ machine: label }}`}</DialogTitle>
      </DialogHeader>
      <DialogPanel>
        {ready ? (
          (picker ?? <p className="text-sm">{gt`${{ machine: label }} is awake.`}</p>)
        ) : refusal !== null ? (
          <div role="alert" className="space-y-1 text-sm">
            <p className="font-medium">{gt`${{ machine: label }} is awake but can't take this thread`}</p>
            <p className="text-muted-foreground">{refusal}</p>
          </div>
        ) : failed ? (
          <div role="alert" className="space-y-1 text-sm">
            <p className="font-medium text-destructive">{gt`${{ machine: label }} didn't wake up`}</p>
            <p className="text-muted-foreground">
              {failureDetail ?? <T>It didn't answer within 3 minutes.</T>}
            </p>
            <Button size="xs" variant="outline" className="mt-2" onClick={retry}>
              <T>Retry</T>
            </Button>
          </div>
        ) : (
          <div role="status" className="flex items-start gap-2.5 text-sm">
            <Spinner size="sm" tone="muted" className="mt-0.5" />
            <div className="min-w-0 space-y-1">
              <p className="font-medium">{gt`Waking ${{ machine: label }}`}</p>
              <p className="text-muted-foreground">
                <T>
                  Its projects show up here when it's ready. You can close this; it keeps waking.
                </T>
              </p>
              {presence?.state === "waking" ? (
                <p className="text-xs text-muted-foreground">
                  <WakingElapsed since={presence.startedAt} />
                </p>
              ) : null}
            </div>
          </div>
        )}
      </DialogPanel>
      <DialogFooter className="sm:justify-between">
        <Button variant="ghost" size="sm" onClick={onBack}>
          ‹ <T>Back</T>
        </Button>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          {ready ? (
            moveButton
          ) : (
            <Button size="sm" disabled>
              <T>Move thread</T>
            </Button>
          )}
        </div>
      </DialogFooter>
    </>
  );
}

/** Sends the wake for a handoff target through whichever online machine wakes it. */
export function useWakeHandoffTarget() {
  const send = useAtomCommand(wakeEnvironment.send, { reportFailure: false, reportDefect: false });
  return (target: EnvironmentId) => {
    const presence = appAtomRegistry.get(wakeEnvironment.presenceAtom(target));
    if (presence !== null && presence.state !== "waking")
      void send({ environmentId: presence.waker.environmentId, input: { environmentId: target } });
  };
}
