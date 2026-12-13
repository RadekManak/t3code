import { useAtomValue } from "@effect/atom-react";
import { useLocation } from "@tanstack/react-router";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { wakeErrorReason } from "@t3tools/client-runtime/fork/wake";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WakeTarget } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { wakeEnvironment, wakeSettingsAnchor } from "./wakeState";

const decodeTarget = Schema.decodeUnknownOption(WakeTarget);

function WakeEditor({
  waker,
  target,
  label,
  saved,
  linked,
  close,
}: {
  readonly waker: EnvironmentId;
  readonly target: EnvironmentId;
  readonly label: string;
  readonly saved: WakeTarget | undefined;
  readonly linked: boolean;
  readonly close: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const settings = useAtomValue(wakeEnvironment.settingsAtom(waker));
  const canSave = useAtomValue(wakeEnvironment.save.permissionAtom(waker));
  const links = settings?._tag === "Success" ? settings.value.links : [];
  const cached =
    settings?._tag === "Success"
      ? settings.value.targets.find((row) => row.target.environmentId === target)?.adapters
      : undefined;
  const { data: discovered } = useEnvironmentQuery(
    linked
      ? wakeEnvironment.info({ environmentId: waker, input: { environmentId: target } })
      : null,
  );
  const adapters = discovered ?? cached ?? [];
  const initialMethod = saved?.method;
  const [method, setMethod] = useState(initialMethod?.type ?? "magic-packet");
  const [mac, setMac] = useState(initialMethod?.type === "magic-packet" ? initialMethod.mac : "");
  const [broadcast, setBroadcast] = useState(
    initialMethod?.type === "magic-packet" ? (initialMethod.broadcast ?? "") : "",
  );
  const [port, setPort] = useState(
    initialMethod?.type === "magic-packet" ? String(initialMethod.port ?? "") : "",
  );
  const [argumentsList, setArgumentsList] = useState(() =>
    (initialMethod?.type === "command" ? initialMethod.argv : [""]).map((value, key) => ({
      key,
      value,
    })),
  );
  const nextArgumentKey = useRef(argumentsList.length);
  const argv = argumentsList.map(({ value }) => value);
  const [alsoWakes, setAlsoWakes] = useState(saved?.alsoWakes ?? []);
  const linkedAlternates = links.filter((link) => link.environmentId !== target);
  const staleAlternates = alsoWakes.filter(
    (id) => !linkedAlternates.some((link) => link.environmentId === id),
  );
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    readonly type: "error" | "sent";
    readonly text: string;
  } | null>(null);
  const save = useAtomCommand(wakeEnvironment.save, { reportFailure: false, reportDefect: false });
  const remove = useAtomCommand(wakeEnvironment.remove, { reportFailure: false });
  const wake = useAtomCommand(wakeEnvironment.send, { reportFailure: false, reportDefect: false });
  const draft = decodeTarget({
    environmentId: target,
    alsoWakes,
    method:
      method === "command"
        ? { type: method, argv }
        : {
            type: method,
            mac: mac.trim(),
            ...(broadcast.trim() === "" ? {} : { broadcast: broadcast.trim() }),
            ...(port.trim() === "" ? {} : { port: Number(port) }),
          },
  });
  const store = async () => {
    if (!canSave || draft._tag === "None") return;
    setBusy(true);
    setFeedback(null);
    const result = await save({ environmentId: waker, input: draft.value });
    setBusy(false);
    if (result._tag === "Success") return close();
    const reason = wakeErrorReason(squashAtomCommandFailure(result));
    setFeedback({
      type: "error",
      text:
        reason === "overlap"
          ? m(msg("An environment can belong to only one wake target."))
          : m(msg("Wake settings could not be saved.")),
    });
  };
  const send = async () => {
    setBusy(true);
    const result = await wake({ environmentId: waker, input: { environmentId: target } });
    setBusy(false);
    setFeedback(
      result._tag === "Success"
        ? { type: "sent", text: m(msg("Wake signal sent.")) }
        : { type: "error", text: m(msg("The wake signal could not be sent.")) },
    );
  };
  const deleteTarget = async () => {
    setBusy(true);
    const result = await remove({ environmentId: waker, input: { environmentId: target } });
    setBusy(false);
    if (result._tag === "Success") close();
    else setFeedback({ type: "error", text: m(msg("Wake settings could not be removed.")) });
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void store();
      }}
    >
      <DialogHeader>
        <DialogTitle>{gt`Wake ${{ label }}`}</DialogTitle>
        <DialogDescription>
          <T>Configure how this environment wakes the linked machine.</T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {!linked ? (
          <p className="text-sm text-muted-foreground">
            <T>Link expired, relink</T>
          </p>
        ) : null}
        <fieldset disabled={!canSave || !linked || busy} className="space-y-4">
          <Select
            value={method}
            onValueChange={(value) => {
              if (value !== null) setMethod(value);
            }}
          >
            <SelectTrigger aria-label={gt`Wake method`}>
              <SelectValue>
                {method === "magic-packet" ? gt`Magic packet` : gt`Run a command on this machine`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="magic-packet">
                <T>Magic packet</T>
              </SelectItem>
              <SelectItem value="command">
                <T>Run a command on this machine</T>
              </SelectItem>
            </SelectPopup>
          </Select>
          {method === "magic-packet" ? (
            <>
              {adapters.length > 0 ? (
                <Select<string>
                  value={adapters.some((adapter) => adapter.mac === mac) ? mac : null}
                  onValueChange={(value) => {
                    if (value !== null) setMac(value);
                  }}
                >
                  <SelectTrigger aria-label={gt`Network adapter`}>
                    <SelectValue placeholder={gt`Choose a network adapter`} />
                  </SelectTrigger>
                  <SelectPopup>
                    {adapters.map((adapter) => (
                      <SelectItem key={adapter.name + adapter.mac} value={adapter.mac}>
                        {adapter.name} · {adapter.mac}
                        {adapter.wakeOnMagicPacket === false ? gt` (wake disabled)` : null}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
              <label className="block space-y-1 text-sm">
                <span>
                  <T>MAC address</T>
                </span>
                <Input
                  value={mac}
                  onChange={(event) => setMac(event.target.value)}
                  placeholder="aa:bb:cc:dd:ee:ff"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1 text-sm">
                  <span>
                    <T>Broadcast address</T>
                  </span>
                  <Input
                    value={broadcast}
                    onChange={(event) => setBroadcast(event.target.value)}
                    placeholder="255.255.255.255"
                  />
                </label>
                <label className="space-y-1 text-sm">
                  <span>
                    <T>UDP port</T>
                  </span>
                  <Input
                    type="number"
                    min={1}
                    max={65535}
                    value={port}
                    onChange={(event) => setPort(event.target.value)}
                    placeholder="9"
                  />
                </label>
              </div>
            </>
          ) : (
            <div className="space-y-2">
              <div className="space-y-0.5 text-sm">
                <p>
                  <T>Command</T>
                </p>
                <p className="text-xs text-muted-foreground">
                  <T>
                    Runs without a shell. Put the program first and each argument in its own field.
                  </T>
                </p>
              </div>
              {argumentsList.map(({ key, value }, index) => (
                <div key={key} className="flex items-center gap-2">
                  <Input
                    aria-label={index === 0 ? gt`Executable` : gt`Argument ${{ position: index }}`}
                    placeholder={index === 0 ? gt`Program, such as ssh` : gt`Argument`}
                    value={value}
                    onChange={(event) =>
                      setArgumentsList(
                        argumentsList.map((arg) =>
                          arg.key === key ? { ...arg, value: event.target.value } : arg,
                        ),
                      )
                    }
                  />
                  {index === 0 ? null : (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setArgumentsList(argumentsList.filter((arg) => arg.key !== key))
                      }
                    >
                      <T>Remove</T>
                    </Button>
                  )}
                </div>
              ))}
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  const key = nextArgumentKey.current++;
                  setArgumentsList([...argumentsList, { key, value: "" }]);
                }}
              >
                <T>Add argument</T>
              </Button>
            </div>
          )}
          {linkedAlternates.length > 0 || staleAlternates.length > 0 ? (
            <div className="space-y-2">
              <p className="text-sm font-medium">
                <T>Also wakes</T>
              </p>
              {linkedAlternates.map((link) => (
                <label key={link.environmentId} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={alsoWakes.includes(link.environmentId)}
                    onCheckedChange={(checked) =>
                      setAlsoWakes(
                        checked
                          ? [...alsoWakes, link.environmentId]
                          : alsoWakes.filter((id) => id !== link.environmentId),
                      )
                    }
                  />
                  {link.label}
                </label>
              ))}
              {staleAlternates.map((id) => (
                <label key={id} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked
                    onCheckedChange={() => setAlsoWakes(alsoWakes.filter((item) => item !== id))}
                  />
                  <span>{id}</span>
                  <span className="text-muted-foreground">{gt`Link expired, relink`}</span>
                </label>
              ))}
            </div>
          ) : null}
        </fieldset>
        {feedback ? (
          <p role={feedback.type === "error" ? "alert" : "status"} className="text-sm">
            {feedback.text}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        {saved ? (
          <>
            <Button
              type="button"
              variant="destructive-outline"
              disabled={busy}
              onClick={() => void deleteTarget()}
            >
              <T>Remove wake settings</T>
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!linked || busy}
              onClick={() => void send()}
            >
              <T>Send wake now</T>
            </Button>
          </>
        ) : null}
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSave || !linked || busy || draft._tag === "None"}>
          <T>Save</T>
        </Button>
      </DialogFooter>
    </form>
  );
}

export function WakeSettingsAction({
  waker,
  target,
  label,
  linked,
}: {
  readonly waker: EnvironmentId;
  readonly target: EnvironmentId;
  readonly label: string;
  readonly linked: boolean;
}) {
  const gt = useGT();
  const anchor = wakeSettingsAnchor(waker, target);
  const hash = useLocation({ select: (location) => location.hash });
  const settings = useAtomValue(wakeEnvironment.settingsAtom(waker));
  const allowed = useAtomValue(wakeEnvironment.save.permissionAtom(waker));
  const [open, setOpen] = useState(() => hash === anchor);
  if (settings?._tag !== "Success") return null;
  const saved = settings.value.targets.find((row) => row.target.environmentId === target)?.target;
  if (saved === undefined && (!linked || !allowed)) return null;
  return (
    <span id={anchor}>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger render={<Button size="xs" variant="outline" />}>
          {linked ? gt({ context: "wake a computer from sleep" })`Wake` : gt`Link expired, relink`}
        </DialogTrigger>
        <DialogPopup>
          {open ? (
            <WakeEditor
              waker={waker}
              target={target}
              label={label}
              linked={linked}
              saved={saved}
              close={() => setOpen(false)}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
    </span>
  );
}

export function RemovedWakeLinks({
  waker,
  linked,
}: {
  readonly waker: EnvironmentId;
  readonly linked: ReadonlyArray<{ readonly environmentId: EnvironmentId }>;
}) {
  const settings = useAtomValue(wakeEnvironment.settingsAtom(waker));
  const missing =
    settings?._tag === "Success"
      ? settings.value.targets.filter(
          (row) => !linked.some((link) => link.environmentId === row.target.environmentId),
        )
      : [];
  return missing.map(({ target }) => (
    <div
      key={target.environmentId}
      className="flex items-center justify-between gap-2 px-4 py-2 text-sm text-muted-foreground"
    >
      <span>{target.environmentId}</span>
      <WakeSettingsAction
        waker={waker}
        target={target.environmentId}
        linked={false}
        label={target.environmentId}
      />
    </div>
  ));
}
