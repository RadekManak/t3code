import { useAtom, useAtomValue } from "@effect/atom-react";
import type { WakePresence } from "@t3tools/client-runtime/fork/wake";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { T, useGT } from "gt-react";
import { MoonIcon, PowerIcon, Settings2Icon } from "lucide-react";
import { type ReactNode, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { useAtomCommand } from "~/state/use-atom-command";
import { WakeSettingsDialog } from "./WakeSettings";
import { wakeEnvironment, wakeSettingsOpenAtom } from "./wakeState";

export const useWakePresence = (id: EnvironmentId) =>
  useAtomValue(wakeEnvironment.presenceAtom(id));

const secondTicks = new Set<() => void>();
let secondTimer: ReturnType<typeof setInterval> | undefined;
const subscribeSecond = (tick: () => void) => {
  secondTicks.add(tick);
  secondTimer ??= setInterval(() => secondTicks.forEach((notify) => notify()), 1000);
  return () => {
    secondTicks.delete(tick);
    if (secondTicks.size === 0) {
      clearInterval(secondTimer);
      secondTimer = undefined;
    }
  };
};
const nowSecond = () => Math.floor(Date.now() / 1000);

/** Minutes and seconds since `since`, updated once a second while shown. */
export function useElapsed(since: DateTime.Utc) {
  const now = useSyncExternalStore(subscribeSecond, nowSecond);
  const seconds = Math.max(0, now - Math.floor(DateTime.toEpochMillis(since) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export const wakeDotClassName = (state: WakePresence["state"]) =>
  state === "asleep"
    ? "bg-info"
    : state === "waking"
      ? "border border-muted-foreground bg-transparent"
      : "bg-destructive";

function WakeDot({ state }: { readonly state: WakePresence["state"] }) {
  return (
    <span
      aria-hidden
      className={cn("inline-block size-1.5 shrink-0 rounded-full", wakeDotClassName(state))}
    />
  );
}

function WakingText({ startedAt }: { readonly startedAt: DateTime.Utc }) {
  const elapsed = useElapsed(startedAt);
  const gt = useGT();
  return <>{gt`Waking… ${{ elapsed }}`}</>;
}

/** The state of a sleeping machine in one short line; only a failed wake uses color. */
export function WakeStatusText({
  presence,
  onDetails,
  className,
  dot = true,
}: {
  readonly presence: WakePresence;
  readonly dot?: boolean;
  readonly onDetails?: () => void;
  readonly className?: string;
}) {
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      {dot ? <WakeDot state={presence.state} /> : null}
      {presence.state === "asleep" ? (
        <span className="truncate">
          <T>Asleep</T>
        </span>
      ) : presence.state === "waking" ? (
        <span className="truncate text-muted-foreground tabular-nums">
          <WakingText startedAt={presence.startedAt} />
        </span>
      ) : (
        <span className="truncate text-destructive">
          <T>Didn't wake up</T>
          {onDetails ? (
            <>
              {" · "}
              <button
                type="button"
                className="rounded-sm underline-offset-2 outline-none hover:underline focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
                onClick={onDetails}
              >
                <T>Details</T>
              </button>
            </>
          ) : null}
        </span>
      )}
    </span>
  );
}

function useWakeNow(target: EnvironmentId) {
  const presence = useWakePresence(target);
  const send = useAtomCommand(wakeEnvironment.send, { reportFailure: false, reportDefect: false });
  if (presence === null || presence.state === "waking") return null;
  return () =>
    void send({ environmentId: presence.waker.environmentId, input: { environmentId: target } });
}

/** The wake slot alone, for places with their own settings entry. */
function WakeButton({
  target,
  label,
  className,
}: {
  readonly target: EnvironmentId;
  readonly label: string;
  readonly className?: string;
}) {
  const gt = useGT();
  const presence = useWakePresence(target);
  const wakeNow = useWakeNow(target);
  if (presence?.state === "waking") {
    return (
      <span
        className={cn("inline-flex size-6 items-center justify-center", className)}
        aria-label={gt`Waking ${{ label }}`}
      >
        <Spinner size="sm" tone="muted" />
      </span>
    );
  }
  if (wakeNow === null) return <span aria-hidden className={cn("inline-flex size-6", className)} />;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-xs"
          className={className}
          aria-label={gt`Wake ${{ label }}`}
          onClick={wakeNow}
        />
      }
      label={gt({ context: "wake a computer from sleep" })`Wake`}
    >
      <PowerIcon className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

/** Two fixed slots, wake and wake settings, so nothing on the row moves as the state changes. */
export function WakeSlots({
  target,
  label,
}: {
  readonly target: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const presence = useWakePresence(target);
  const setupHosts = useAtomValue(wakeEnvironment.setupHostsAtom(target));
  const [openFor, setOpenFor] = useAtom(wakeSettingsOpenAtom);
  const configured = presence !== null || setupHosts.some((host) => host.configured);
  const canSetUp = configured || setupHosts.length > 0;
  return (
    <>
      <WakeButton target={target} label={label} />
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            disabled={!canSetUp}
            aria-label={gt`Wake settings for ${{ label }}`}
            onClick={() => setOpenFor(target)}
          />
        }
        label={canSetUp ? gt`Wake settings` : gt`No linked machine can wake ${{ label }}`}
      >
        <Settings2Icon className={cn("size-3.5", !configured && "opacity-55")} />
      </SharedTooltipTrigger>
      {openFor === target ? (
        <WakeSettingsDialog
          target={target}
          label={label}
          open
          onOpenChange={(open) => setOpenFor(open ? target : null)}
        />
      ) : null}
    </>
  );
}

/** The moon a sleeping machine shows wherever it can be picked; picking never wakes it. */
export function AsleepMoon({
  target,
  chip = false,
  className,
}: {
  readonly target: EnvironmentId;
  /** The composer's Run on chip, where the moon sits next to the chosen machine. */
  readonly chip?: boolean;
  readonly className?: string;
}) {
  const gt = useGT();
  const presence = useWakePresence(target);
  if (presence === null) return null;
  const label =
    presence.state === "failed"
      ? gt`Didn't wake up. Sending tries again.`
      : presence.state === "waking"
        ? gt`Waking up.`
        : gt`Asleep, wakes when you send.`;
  if (chip) {
    return presence.state === "waking" ? (
      <Spinner aria-label={label} size="xs" tone="muted" className={cn("shrink-0", className)} />
    ) : (
      <MoonIcon
        aria-label={label}
        className={cn(
          "size-3 shrink-0",
          presence.state === "failed" ? "text-destructive" : "text-muted-foreground",
          className,
        )}
      />
    );
  }
  return (
    <SharedTooltipTrigger
      render={<span className={cn("inline-flex shrink-0 text-muted-foreground", className)} />}
      label={label}
    >
      <MoonIcon aria-label={gt`Asleep`} className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

/** A map node's status line; a sleeping machine reads as asleep, never as a connection error. */
export function WakeNodeStatus({
  target,
  children,
}: {
  readonly target: EnvironmentId;
  readonly children: ReactNode;
}) {
  const presence = useWakePresence(target);
  return presence === null ? children : <WakeStatusText presence={presence} dot={false} />;
}

/** The status dot on a map node's icon, recolored while the machine sleeps or wakes. */
export function WakeNodeDot({
  target,
  className,
}: {
  readonly target: EnvironmentId;
  readonly className: string;
}) {
  const presence = useWakePresence(target);
  return (
    <span
      aria-hidden
      className={cn(
        "absolute -right-1 -bottom-1 size-2.5 rounded-full border-2 border-card",
        presence === null ? className : wakeDotClassName(presence.state),
      )}
    />
  );
}

/** One wake badge on a map node's corner, outside the node so it never covers the name. */
export function WakeNodeBadge({
  target,
  label,
  left,
  top,
}: {
  readonly target: EnvironmentId;
  readonly label: string;
  readonly left: number;
  readonly top: number;
}) {
  const presence = useWakePresence(target);
  if (presence === null) return null;
  return (
    <span
      style={{ left, top }}
      className="absolute flex size-6 items-center justify-center rounded-full border border-border bg-card shadow-sm/5"
    >
      <WakeButton target={target} label={label} />
    </span>
  );
}

/** The Run on chip's tooltip line for a sleeping machine. */
export function AsleepHint({ target }: { readonly target: EnvironmentId }) {
  const gt = useGT();
  const presence = useWakePresence(target);
  if (presence === null) return null;
  return (
    <>
      {" · "}
      {presence.state === "failed"
        ? gt`Didn't wake up. Sending tries again.`
        : presence.state === "waking"
          ? gt`Waking up.`
          : gt`Asleep. Wakes when you send.`}
    </>
  );
}
