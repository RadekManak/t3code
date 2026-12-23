import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";

import * as NetService from "@t3tools/shared/Net";

import type { DesktopSettings } from "../settings/DesktopAppSettings.ts";
import { m } from "../i18n/messages.ts";

const DEFAULT_PRIMARY_PORT = 3773;

// Peer links store host:port, so the Windows server and its WSL companion never move:
// a scan that skips a busy port strands every device linked to the old one.
export const fixedPrimaryPort = (
  platform: NodeJS.Platform,
  settings: Pick<DesktopSettings, "wslBackendEnabled" | "wslOnly">,
  configuredPort: Option.Option<number>,
): Option.Option<number> =>
  platform === "win32" && settings.wslBackendEnabled && !settings.wslOnly
    ? Option.some(Option.getOrElse(configuredPort, () => DEFAULT_PRIMARY_PORT))
    : Option.none();

export const wslCompanionPort = (primaryPort: number) => primaryPort + 1;

export const isPortFree = Effect.fn("desktop.fork.isPortFree")(function* (
  port: number,
  hosts: ReadonlyArray<string>,
) {
  const net = yield* NetService.NetService;
  for (const host of hosts) {
    if (!(yield* net.canListenOnHost(port, host))) return false;
  }
  return true;
});

export const primaryPortTakenTitle = () => m(msg("Port in use"));

export const primaryPortTakenMessage = (port: number) =>
  m(
    msg`Another program is using port ${{ port: String(port) }}. T3 Code keeps its Windows server on this port and its WSL server on the next one so linked devices can always reach them. Close that program and reopen T3 Code, or set T3CODE_PORT to choose another port.`,
  );

export const wslPortTakenMessage = (port: number) =>
  m(
    msg`Another program is using port ${{ port: String(port) }}, which T3 Code keeps for its WSL server so linked devices can always reach it. Close that program and reopen T3 Code.`,
  );
