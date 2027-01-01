import { useAtomValue } from "@effect/atom-react";
import type { WakePresence } from "@t3tools/client-runtime/fork/wake";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { T, useGT } from "gt-react";
import { PowerIcon } from "lucide-react";
import { Fragment, type ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { useAtomCommand } from "~/state/use-atom-command";
import { useWakePresence } from "./WakePresence";
import { wakeEnvironment } from "./wakeState";

/**
 * A linked machine's wake state as its waker sees it: a link that answers is awake even when this
 * client has no connection of its own to that machine.
 */
export function useLinkWakePresence(target: EnvironmentId, reachable: boolean) {
  const presence = useWakePresence(target);
  if (presence === null) return null;
  return reachable && presence.state !== "waking" ? null : presence;
}

/** Machines that wake together share one group with a rail; the rest render as before. */
export function WakeGroupedLinks<Link extends { readonly environmentId: EnvironmentId }>({
  waker,
  links,
  renderRow,
}: {
  readonly waker: EnvironmentId;
  readonly links: readonly Link[];
  readonly renderRow: (link: Link) => ReactNode;
}) {
  const settings = useAtomValue(wakeEnvironment.settingsAtom(waker));
  const groups =
    settings?._tag === "Success"
      ? settings.value.targets.flatMap(({ target }) => {
          const members = [target.environmentId, ...target.alsoWakes].flatMap((id) => {
            const link = links.find((entry) => entry.environmentId === id);
            return link === undefined ? [] : [link];
          });
          return members.length > 1 ? [{ method: target.method.type, members }] : [];
        })
      : [];
  const grouped = new Set(
    groups.flatMap(({ members }) => members.map((link) => link.environmentId)),
  );
  return (
    <>
      {groups.map(({ method, members }) => (
        <div key={members[0]!.environmentId} className="py-1">
          <p className="flex items-center gap-1.5 px-4 pt-2 text-xs font-medium text-info-foreground">
            <PowerIcon aria-hidden className="size-3" />
            {method === "command" ? (
              <T>Wake together · command</T>
            ) : (
              <T>Wake together · Wake-on-LAN</T>
            )}
          </p>
          <div className="ms-4 border-s-2 border-info/32">
            {members.map((link) => (
              <div key={link.environmentId}>{renderRow(link)}</div>
            ))}
          </div>
        </div>
      ))}
      {links
        .filter((link) => !grouped.has(link.environmentId))
        .map((link) => (
          // No wrapper: "Show more" focuses the row after the last one it showed.
          <Fragment key={link.environmentId}>{renderRow(link)}</Fragment>
        ))}
    </>
  );
}

/** The "Wake" button on a link row; it keeps its place and dims when there is nothing to wake. */
export function WakeLinkAction({
  waker,
  target,
  presence,
}: {
  readonly waker: EnvironmentId;
  readonly target: EnvironmentId;
  readonly presence: WakePresence | null;
}) {
  const gt = useGT();
  const send = useAtomCommand(wakeEnvironment.send, { reportFailure: false, reportDefect: false });
  const settings = useAtomValue(wakeEnvironment.settingsAtom(waker));
  const wakeable =
    settings?._tag === "Success" && settings.value.wakeable.includes(target) && presence !== null;
  return (
    <Button
      size="xs"
      variant="outline"
      disabled={!wakeable || presence?.state === "waking"}
      onClick={() => void send({ environmentId: waker, input: { environmentId: target } })}
    >
      {presence?.state === "waking" ? <Spinner size="xs" tone="muted" /> : null}
      {gt({ context: "wake a computer from sleep" })`Wake`}
    </Button>
  );
}
