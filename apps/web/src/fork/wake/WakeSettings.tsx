import { useAtomValue } from "@effect/atom-react";
import { useLocation } from "@tanstack/react-router";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { wakeErrorReason } from "@t3tools/client-runtime/fork/wake";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type WakeInfo,
  type WakeTargets,
  type WakeTry,
  WakeTarget,
  wakeCommandArgv,
  wakeCommandLine,
} from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { cn } from "~/lib/utils";
import { environmentPresentations } from "~/state/presentation";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { useWakePresence, WakeStatusText } from "./WakePresence";
import { wakeEnvironment, wakeSettingsAnchor } from "./wakeState";

const decodeTarget = Schema.decodeUnknownOption(WakeTarget);

const timeOf = (at: DateTime.Utc) =>
  new Date(DateTime.toEpochMillis(at)).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });

function useTryOutcome() {
  const gt = useGT();
  return (attempt: WakeTry) => {
    if (attempt.ok) return gt`sent`;
    switch (attempt.failure) {
      case "not-found":
        return gt`couldn't find the program`;
      case "permission":
        return gt`not allowed to run it`;
      case "exit":
        return attempt.exitCode === undefined
          ? gt`it failed`
          : gt`exited with code ${{ code: attempt.exitCode }}`;
      case "timeout":
        return gt`it didn't finish`;
      case "send-failed":
        return gt`the signal couldn't be sent`;
      default:
        return gt`couldn't start it`;
    }
  };
}

/** A quiet line for the last run of the wake method that opens to the real output. */
function LastTry({ attempt }: { readonly attempt: WakeTry }) {
  const outcome = useTryOutcome()(attempt);
  const time = timeOf(attempt.at);
  const output = [...new Set([attempt.detail, attempt.output].filter(Boolean))].join("\n");
  const gt = useGT();
  const line = (
    <span className={cn(!attempt.ok && "text-destructive")}>
      {gt`Last try · ${{ time }} · ${{ outcome }}`}
    </span>
  );
  if (output === "") return <p className="text-xs text-muted-foreground">{line}</p>;
  return (
    <Collapsible defaultOpen={!attempt.ok}>
      <CollapsibleTrigger className="group/last-try flex items-center gap-1 text-xs text-muted-foreground">
        {line}
        <ChevronRightIcon
          aria-hidden
          className="size-3 transition-transform group-data-[panel-open]/last-try:rotate-90"
        />
      </CollapsibleTrigger>
      <CollapsiblePanel>
        <pre className="mt-1.5 max-h-40 overflow-auto rounded-md bg-muted/60 px-2.5 py-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {output}
        </pre>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function CopyMac({ mac }: { readonly mac: string }) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "MAC address",
      unavailableMessage: msg("Clipboard API is unavailable while copying the MAC address."),
      failureMessage: msg("Failed to copy the MAC address to the clipboard."),
    },
  });
  return (
    <Button
      type="button"
      size="icon-xs"
      variant="ghost-muted"
      aria-label={gt`Copy ${{ mac }}`}
      onClick={() => copyToClipboard(mac, undefined)}
    >
      {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
    </Button>
  );
}

function MethodCard({
  selected,
  title,
  hint,
  onSelect,
}: {
  readonly selected: boolean;
  readonly title: string;
  readonly hint: string;
  readonly onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        "flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected ? "border-foreground/40 bg-accent/60" : "border-border hover:bg-accent/30",
      )}
    >
      <span className="text-sm font-medium">{title}</span>
      <span className="text-xs text-muted-foreground">{hint}</span>
    </button>
  );
}

type WakeEditorProps = {
  readonly waker: EnvironmentId;
  readonly target: EnvironmentId;
  readonly label: string;
  readonly wakers: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>;
  readonly pickWaker: (waker: EnvironmentId) => void;
  readonly close: () => void;
};

/** The form starts from the saved settings, so it waits for them rather than saving blanks. */
function WakeEditor(props: WakeEditorProps) {
  const gt = useGT();
  const settings = useAtomValue(wakeEnvironment.settingsAtom(props.waker));
  if (settings !== null && settings._tag === "Success") {
    return <WakeEditorForm {...props} value={settings.value} />;
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle>{gt`Wake ${{ label: props.label }}`}</DialogTitle>
      </DialogHeader>
      <DialogPanel>
        {settings !== null && settings._tag === "Failure" ? (
          <p className="text-sm text-destructive">
            <T>Wake settings could not be loaded.</T>
          </p>
        ) : (
          <Spinner size="sm" />
        )}
      </DialogPanel>
    </>
  );
}

function WakeEditorForm({
  waker,
  target,
  label,
  wakers,
  pickWaker,
  close,
  value,
}: WakeEditorProps & { readonly value: WakeTargets }) {
  const gt = useGT();
  const m = useMessages();
  const canSave = useAtomValue(wakeEnvironment.save.permissionAtom(waker));
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const wakerEnvironment = presentations.get(waker)?.serverConfig?.environment;
  const canTest =
    useAtomValue(wakeEnvironment.test.permissionAtom(waker)) &&
    wakerEnvironment?.capabilities.forkWakeLifecycle === true;
  const wakerOs = wakerEnvironment?.platform.os;
  const links = value.links;
  const row = value.targets.find(
    ({ target: saved }) => saved.environmentId === target || saved.alsoWakes.includes(target),
  );
  const saved = row?.target;
  const root = saved?.environmentId ?? target;
  const rootLabel = links.find((link) => link.environmentId === root)?.label ?? label;
  const linked = links.some((link) => link.environmentId === root);
  const live = presentations.get(root)?.connection.phase === "connected";
  const { data: discovered } = useEnvironmentQuery(
    linked
      ? wakeEnvironment.info({
          environmentId: waker,
          input: { environmentId: root, ...(live ? { live } : {}) },
        })
      : null,
  );
  const adapters: WakeInfo = discovered ?? row?.adapters ?? value.adapters?.[root] ?? [];
  const presence = useWakePresence(root);
  const serverTry = useAtomValue(wakeEnvironment.lastTryAtom(waker, root));
  const initial = saved?.method;
  const savedArgv = initial?.type === "command" ? initial.argv : null;
  const [method, setMethod] = useState(initial?.type ?? "magic-packet");
  const [mac, setMac] = useState(initial?.type === "magic-packet" ? initial.mac : "");
  const [broadcast, setBroadcast] = useState(
    initial?.type === "magic-packet" ? (initial.broadcast ?? "") : "",
  );
  const [port, setPort] = useState(
    initial?.type === "magic-packet" ? String(initial.port ?? "") : "",
  );
  const [line, setLine] = useState(savedArgv === null ? "" : wakeCommandLine(savedArgv));
  const [alsoWakes, setAlsoWakes] = useState(saved?.alsoWakes ?? []);
  const alternates = links.filter((link) => link.environmentId !== root);
  const stale = alsoWakes.filter((id) => !alternates.some((link) => link.environmentId === id));
  const [busy, setBusy] = useState<"save" | "test" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localTry, setLocalTry] = useState<WakeTry | null>(null);
  const save = useAtomCommand(wakeEnvironment.save, { reportFailure: false, reportDefect: false });
  const remove = useAtomCommand(wakeEnvironment.remove, { reportFailure: false });
  const test = useAtomCommand(wakeEnvironment.test, { reportFailure: false, reportDefect: false });
  const knownMac = adapters.some((adapter) => adapter.mac === mac);
  const [advanced, setAdvanced] = useState(
    () => broadcast !== "" || port !== "" || (mac !== "" && !knownMac),
  );
  const trimmedLine = line.trim();
  const argv =
    savedArgv !== null && trimmedLine === wakeCommandLine(savedArgv)
      ? savedArgv
      : wakeCommandArgv(trimmedLine, wakerOs);
  const draft = decodeTarget({
    environmentId: root,
    alsoWakes,
    method:
      method === "command"
        ? { type: method, argv: trimmedLine === "" ? [""] : argv }
        : {
            type: method,
            mac: mac.trim(),
            ...(broadcast.trim() === "" ? {} : { broadcast: broadcast.trim() }),
            ...(port.trim() === "" ? {} : { port: Number(port) }),
          },
  });
  const lastTry =
    localTry !== null &&
    (serverTry === null ||
      DateTime.toEpochMillis(localTry.at) >= DateTime.toEpochMillis(serverTry.at))
      ? localTry
      : serverTry;
  const disabled = !canSave || !linked || busy !== null;

  const store = async () => {
    if (!canSave || draft._tag === "None") return;
    setBusy("save");
    setError(null);
    const result = await save({ environmentId: waker, input: draft.value });
    setBusy(null);
    if (result._tag === "Success") return close();
    const reason = wakeErrorReason(squashAtomCommandFailure(result));
    setError(
      reason === "overlap"
        ? m(msg("An environment can belong to only one wake target."))
        : m(msg("Wake settings could not be saved.")),
    );
  };
  const runTest = async () => {
    if (draft._tag === "None") return;
    setBusy("test");
    setError(null);
    const result = await test({ environmentId: waker, input: draft.value });
    setBusy(null);
    if (result._tag === "Success") setLocalTry(result.value);
    else
      setError(
        wakeErrorReason(squashAtomCommandFailure(result)) === "link-unavailable"
          ? m(msg("Link expired, relink"))
          : m(msg("The test could not run.")),
      );
  };
  const deleteTarget = async () => {
    setBusy("remove");
    const result = await remove({ environmentId: waker, input: { environmentId: root } });
    setBusy(null);
    if (result._tag === "Success") close();
    else setError(m(msg("Wake settings could not be removed.")));
  };
  const testButton = (text: string) => (
    <Button
      type="button"
      variant="outline"
      size="sm"
      disabled={!canTest || !linked || busy !== null || draft._tag === "None"}
      onClick={() => void runTest()}
    >
      {busy === "test" ? <Spinner size="xs" /> : null}
      {text}
    </Button>
  );

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void store();
      }}
    >
      <DialogHeader>
        <DialogTitle>{gt`Wake ${{ label: rootLabel }}`}</DialogTitle>
        <div className="text-sm text-muted-foreground">
          {presence === null ? <T>Awake</T> : <WakeStatusText presence={presence} />}
        </div>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-col gap-5">
          {wakers.length > 1 ? (
            <label className="block space-y-1.5 text-sm">
              <span className="font-medium">
                <T>Set up on</T>
              </span>
              <Select<EnvironmentId>
                value={waker}
                onValueChange={(next) => {
                  if (next !== null) pickWaker(next);
                }}
              >
                <SelectTrigger aria-label={gt`Machine that sends the wake`}>
                  <SelectValue>
                    {wakers.find((entry) => entry.environmentId === waker)?.label}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {wakers.map((entry) => (
                    <SelectItem key={entry.environmentId} value={entry.environmentId}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
          ) : null}
          {!linked ? (
            <p className="text-sm text-muted-foreground">
              <T>Link expired, relink</T>
            </p>
          ) : null}
          <fieldset disabled={disabled} className="space-y-5">
            <div className="space-y-2">
              <p className="text-sm font-medium">
                <T>How to wake it</T>
              </p>
              <div role="radiogroup" className="grid grid-cols-2 gap-2">
                <MethodCard
                  selected={method === "magic-packet"}
                  title={gt`Wake-on-LAN`}
                  hint={gt`Signal its network card`}
                  onSelect={() => setMethod("magic-packet")}
                />
                <MethodCard
                  selected={method === "command"}
                  title={gt`Custom command`}
                  hint={gt`For phones, smart plugs, scripts`}
                  onSelect={() => setMethod("command")}
                />
              </div>
            </div>
            {method === "magic-packet" ? (
              <div className="space-y-2">
                <p className="text-sm font-medium">
                  <T>Network adapter</T>
                </p>
                {adapters.length > 0 ? (
                  <div role="radiogroup" className="space-y-1">
                    {adapters.map((adapter) => (
                      <button
                        key={adapter.name + adapter.mac}
                        type="button"
                        role="radio"
                        aria-checked={adapter.mac === mac}
                        onClick={() => setMac(adapter.mac)}
                        className={cn(
                          "flex w-full items-center justify-between gap-3 rounded-md border px-3 py-1.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                          adapter.mac === mac
                            ? "border-foreground/40 bg-accent/60"
                            : "border-border hover:bg-accent/30",
                        )}
                      >
                        <span className="truncate">
                          {adapter.name}
                          {adapter.wakeOnMagicPacket === false ? (
                            <span className="text-muted-foreground"> · {gt`wake disabled`}</span>
                          ) : null}
                        </span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {adapter.mac}
                        </span>
                      </button>
                    ))}
                    <p className="text-xs text-muted-foreground">
                      <T>Found on the machine while it was awake</T>
                    </p>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    <T>No network cards known yet. They show up after the machine connects once.</T>
                  </p>
                )}
                <Collapsible open={advanced || adapters.length === 0} onOpenChange={setAdvanced}>
                  {adapters.length > 0 ? (
                    <CollapsibleTrigger className="group/advanced flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
                      <T>Advanced: broadcast address, port</T>
                      <ChevronRightIcon
                        aria-hidden
                        className="size-3 transition-transform group-data-[panel-open]/advanced:rotate-90"
                      />
                    </CollapsibleTrigger>
                  ) : null}
                  <CollapsiblePanel>
                    <div className="mt-2 grid grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(0,1fr)] gap-2">
                      <label className="space-y-1 text-xs">
                        <span>
                          <T>MAC address</T>
                        </span>
                        <Input
                          value={mac}
                          onChange={(event) => setMac(event.target.value)}
                          placeholder="aa:bb:cc:dd:ee:ff"
                        />
                      </label>
                      <label className="space-y-1 text-xs">
                        <span>
                          <T>Broadcast address</T>
                        </span>
                        <Input
                          value={broadcast}
                          onChange={(event) => setBroadcast(event.target.value)}
                          placeholder="255.255.255.255"
                        />
                      </label>
                      <label className="space-y-1 text-xs">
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
                  </CollapsiblePanel>
                </Collapsible>
              </div>
            ) : (
              <div className="space-y-2">
                <label className="block space-y-1 text-sm">
                  <span className="font-medium">
                    <T>Command</T>
                  </span>
                  <div className="flex items-center gap-2">
                    <Input
                      value={line}
                      onChange={(event) => setLine(event.target.value)}
                      placeholder={gt`A command this machine runs, such as ssh host wake`}
                      spellCheck={false}
                    />
                    {testButton(gt`Try it`)}
                  </div>
                </label>
                {adapters.length > 0 ? (
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">
                      <T>Its network cards:</T>
                    </p>
                    {adapters.map((adapter) => (
                      <div
                        key={adapter.name + adapter.mac}
                        className="flex items-center justify-between gap-2 text-xs"
                      >
                        <span className="truncate text-muted-foreground">{adapter.name}</span>
                        <span className="flex items-center gap-1 font-mono">
                          {adapter.mac}
                          <CopyMac mac={adapter.mac} />
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
            {lastTry !== null ? <LastTry attempt={lastTry} /> : null}
            {alternates.length > 0 || stale.length > 0 ? (
              <div className="space-y-2">
                <p className="text-sm font-medium">
                  <T>Wakes together</T>
                </p>
                {alternates.map((link) => (
                  <label
                    key={link.environmentId}
                    className="flex items-center justify-between gap-3 text-sm"
                  >
                    <span className="truncate">{link.label}</span>
                    <Switch
                      size="sm"
                      checked={alsoWakes.includes(link.environmentId)}
                      onCheckedChange={(checked) =>
                        setAlsoWakes(
                          checked
                            ? [...alsoWakes, link.environmentId]
                            : alsoWakes.filter((id) => id !== link.environmentId),
                        )
                      }
                    />
                  </label>
                ))}
                {stale.map((id) => (
                  <label key={id} className="flex items-center justify-between gap-3 text-sm">
                    <span className="truncate text-muted-foreground">
                      {id} · {gt`Link expired, relink`}
                    </span>
                    <Switch
                      size="sm"
                      checked
                      onCheckedChange={() => setAlsoWakes(alsoWakes.filter((item) => item !== id))}
                    />
                  </label>
                ))}
              </div>
            ) : null}
          </fieldset>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter className="sm:justify-between">
        {saved ? (
          <Button
            type="button"
            variant="ghost-destructive"
            size="sm"
            disabled={busy !== null}
            onClick={() => void deleteTarget()}
          >
            <T>Remove</T>
          </Button>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-2">
          {method === "magic-packet" ? testButton(gt`Test wake`) : null}
          <Button type="submit" disabled={disabled || draft._tag === "None"}>
            {busy === "save" ? <Spinner size="xs" /> : null}
            <T>Save</T>
          </Button>
        </div>
      </DialogFooter>
    </form>
  );
}

/**
 * Wake settings for `target`. The machine that sends the wake is `waker` when given, the one that
 * already wakes it, or the only online machine linked to it; with several, the user picks.
 */
export function WakeSettingsDialog({
  target,
  label,
  waker: fixedWaker,
  open,
  onOpenChange,
}: {
  readonly target: EnvironmentId;
  readonly label: string;
  readonly waker?: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const presence = useWakePresence(target);
  const hosts = useAtomValue(wakeEnvironment.setupHostsAtom(target));
  const [picked, setPicked] = useState<EnvironmentId | null>(null);
  const configured =
    presence?.waker.environmentId ?? hosts.find((host) => host.configured)?.environmentId;
  const waker = fixedWaker ?? picked ?? configured ?? hosts[0]?.environmentId ?? null;
  const wakers = fixedWaker === undefined && configured === undefined ? hosts : [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup>
        {open && waker !== null ? (
          <WakeEditor
            key={waker}
            waker={waker}
            target={target}
            label={label}
            wakers={wakers}
            pickWaker={setPicked}
            close={() => onOpenChange(false)}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

/** The "Wake settings" button on a link row; the settings belong to `waker`. */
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
  const saved = settings.value.targets.some(
    ({ target: row }) => row.environmentId === target || row.alsoWakes.includes(target),
  );
  if (!saved && (!linked || !allowed)) return null;
  return (
    <span id={anchor} className="inline-flex">
      <Button size="xs" variant="outline" onClick={() => setOpen(true)}>
        {linked ? gt`Wake settings` : gt`Link expired, relink`}
      </Button>
      {open ? (
        <WakeSettingsDialog
          target={target}
          label={label}
          waker={waker}
          open
          onOpenChange={setOpen}
        />
      ) : null}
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
