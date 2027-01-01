import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  MacAddress,
  WAKE_ADAPTER_LIMIT,
  WAKE_ADAPTER_NAME_LIMIT,
  type WakeInfo,
} from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../../processRunner.ts";

const decodeMac = Schema.decodeUnknownOption(MacAddress);
const decodeWindowsAdapters = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        mac: Schema.NullOr(Schema.String),
        wake: Schema.NullOr(Schema.String),
      }),
    ),
  ),
);
const WINDOWS_ADAPTERS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$adapters = @(Get-NetAdapter -Physical | ForEach-Object {
  $power = $_ | Get-NetAdapterPowerManagement -ErrorAction SilentlyContinue
  @{ name = $_.Name; mac = $_.MacAddress; wake = if ($power) { [string]$power.WakeOnMagicPacket } }
})
ConvertTo-Json -InputObject $adapters -Compress
`;

export const boundWakeAdapters = (adapters: WakeInfo = []) =>
  adapters.slice(0, WAKE_ADAPTER_LIMIT).map((adapter) => ({
    ...adapter,
    name: adapter.name.slice(0, WAKE_ADAPTER_NAME_LIMIT),
  }));

export const readWakeAdapters = Effect.fn("EnvironmentWake.readAdapters")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  switch (yield* HostProcess.Platform) {
    case "linux": {
      const release = yield* fs
        .readFileString("/proc/sys/kernel/osrelease")
        .pipe(Effect.orElseSucceed(() => ""));
      if (/microsoft/i.test(release)) return [];
      const root = "/sys/class/net";
      const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed(() => []));
      const adapters = yield* Effect.forEach(names, (name) =>
        Effect.gen(function* () {
          if (!(yield* fs.exists(path.join(root, name, "device")))) return Option.none();
          const raw = yield* fs.readFileString(path.join(root, name, "address"));
          return Option.map(decodeMac(raw.trim()), (mac) => ({ name, mac }));
        }).pipe(Effect.catch(() => Effect.succeedNone)),
      );
      return adapters.flatMap(Option.toArray);
    }
    case "win32": {
      const adapters = yield* runner
        .run({
          command: "powershell.exe",
          args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_ADAPTERS],
          timeout: "15 seconds",
          maxOutputBytes: 64 * 1024,
        })
        .pipe(
          Effect.flatMap((result) => decodeWindowsAdapters(result.stdout.replace(/^\ufeff/, ""))),
          Effect.orElseSucceed(() => []),
        );
      return adapters.flatMap(({ name, mac, wake }) => {
        const address = decodeMac(mac);
        if (Option.isNone(address)) return [];
        return [
          {
            name,
            mac: address.value,
            ...(wake === "Enabled" || wake === "Disabled"
              ? { wakeOnMagicPacket: wake === "Enabled" }
              : {}),
          },
        ];
      });
    }
    case "darwin": {
      const stdout = yield* runner
        .run({
          command: "/usr/sbin/networksetup",
          args: ["-listallhardwareports"],
          env: { ...(yield* HostProcess.Environment), LANG: "C", LC_ALL: "C" },
          timeout: "5 seconds",
          maxOutputBytes: 64 * 1024,
        })
        .pipe(
          Effect.map((result) => result.stdout),
          Effect.orElseSucceed(() => ""),
        );
      const adapters: WakeInfo = Array.from(
        stdout.matchAll(
          /Hardware Port: ([^\r\n]+)\r?\nDevice: en\d+\r?\nEthernet Address: ([^\r\n]+)/g,
        ),
      ).flatMap(([, name, raw]) => {
        const mac = decodeMac(raw);
        return name !== undefined && Option.isSome(mac) ? [{ name, mac: mac.value }] : [];
      });
      return adapters;
    }
    default:
      return [];
  }
});
