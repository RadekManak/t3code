import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";

import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { CommandId, EnvironmentId } from "../baseSchemas.ts";
import { PeerLinkName } from "../peerLink.ts";
import { OrchestrationV2Command, OrchestrationV2ThreadLaunchInput } from "../orchestrationV2.ts";
import { ProviderInteractionMode, RuntimeMode } from "../providerPolicy.ts";

export const MacAddress = Schema.String.check(
  Schema.isPattern(/^(?:[\da-f]{2}:){5}[\da-f]{2}$|^(?:[\da-f]{2}-){5}[\da-f]{2}$/i),
).pipe(
  Schema.decodeTo(
    Schema.String.check(Schema.isPattern(/^(?:[\da-f]{2}:){5}[\da-f]{2}$/)).pipe(
      Schema.brand("MacAddress"),
    ),
    {
      decode: SchemaGetter.transform((value: string) => value.toLowerCase().replaceAll("-", ":")),
      encode: SchemaGetter.transform((value: string) => value),
    },
  ),
);
export type MacAddress = typeof MacAddress.Type;

const BroadcastAddress = Schema.String.check(
  Schema.isPattern(
    /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/,
  ),
);

export const isWakeBroadcastAddress = Schema.is(
  BroadcastAddress.check(
    Schema.makeFilter(
      (address) => {
        const [first, second] = address.split(".").map(Number);
        return (
          address === "255.255.255.255" ||
          first === 10 ||
          (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
          (first === 192 && second === 168)
        );
      },
      { expected: "a private IPv4 address or 255.255.255.255" },
    ),
  ),
);

export const WakeMethod = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("magic-packet"),
    mac: MacAddress,
    broadcast: Schema.optionalKey(BroadcastAddress),
    port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 }))),
  }),
  Schema.Struct({
    type: Schema.Literal("command"),
    argv: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[^\0]*$/))).check(
      Schema.makeFilter(([executable]) => executable.trim().length > 0),
    ),
  }),
]);

export const WakeStoredTarget = Schema.Struct({
  environmentId: EnvironmentId,
  alsoWakes: Schema.Array(EnvironmentId),
  method: WakeMethod,
});
export const WakeTarget = WakeStoredTarget.check(
  Schema.makeFilter(
    ({ method }) =>
      method.type === "command" ||
      method.broadcast === undefined ||
      isWakeBroadcastAddress(method.broadcast),
    { expected: "a wake target with a private IPv4 broadcast address" },
  ),
);
export type WakeTarget = typeof WakeTarget.Type;
export type WakeMethod = WakeTarget["method"];

const POSIX_SHELL = ["/bin/sh", "-c"] as const;
const WINDOWS_SHELL = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"] as const;

/** Runs one command line through the waker's own shell. */
export function wakeCommandArgv(line: string, wakerOs: string | undefined) {
  return [...(wakerOs === "windows" ? WINDOWS_SHELL : POSIX_SHELL), line] as const;
}

const startsWith = (argv: readonly string[], prefix: readonly string[]) =>
  argv.length === prefix.length + 1 && prefix.every((part, index) => argv[index] === part);

const quoteArgument = (arg: string) =>
  arg !== "" && /^[\w@%+=:,./~-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;

/** The line the user typed, or a quoted rendering of a saved argument list. */
export function wakeCommandLine(argv: readonly string[]): string {
  if (startsWith(argv, POSIX_SHELL) || startsWith(argv, WINDOWS_SHELL)) return argv.at(-1) ?? "";
  return argv.map(quoteArgument).join(" ");
}

const WakeAdapter = Schema.Struct({
  name: Schema.String,
  mac: MacAddress,
  wakeOnMagicPacket: Schema.optionalKey(Schema.Boolean),
});
export const WAKE_ADAPTER_LIMIT = 32;
export const WAKE_ADAPTER_NAME_LIMIT = 256;
export const WakeStoredInfo = Schema.Array(WakeAdapter);
export const WakeInfo = Schema.Array(
  WakeAdapter.mapFields((fields) => ({
    ...fields,
    name: fields.name.check(Schema.isMaxLength(WAKE_ADAPTER_NAME_LIMIT)),
  })),
).check(Schema.isMaxLength(WAKE_ADAPTER_LIMIT));
export type WakeInfo = typeof WakeInfo.Type;

const WakeTargetRow = Schema.Struct({
  target: WakeStoredTarget,
  linked: Schema.Boolean,
  adapters: WakeInfo,
});
const WakeTargets = Schema.Struct({
  targets: Schema.Array(WakeTargetRow),
  wakeable: Schema.Array(EnvironmentId),
  relayable: Schema.Array(EnvironmentId),
  links: Schema.Array(PeerLinkName),
  /** Adapters last learned from each linked machine, saved as a target or not. */
  adapters: Schema.optionalKey(Schema.Record(Schema.String, WakeInfo)),
});
export type WakeTargets = typeof WakeTargets.Type;

const WakeReceipt = Schema.Struct({
  sentAt: Schema.DateTimeUtc,
  via: EnvironmentId,
});
export type WakeReceipt = typeof WakeReceipt.Type;

/** Why a wake method did not run; `exit` carries the exit code and output. */
export const WakeFailure = Schema.Literals(["not-found", "permission", "exit", "timeout", "spawn"]);
export type WakeFailure = typeof WakeFailure.Type;

export class WakeError extends Schema.TaggedError<WakeError>()("WakeError", {
  reason: Schema.Literals([
    "not-configured",
    "link-unavailable",
    "overlap",
    "command-failed",
    "send-failed",
    "rate-limited",
    "queue-full",
    "invalid-message",
    "expired",
    "timeout",
    "storage",
    "not-found",
    "delivering",
  ]),
  exitCode: Schema.optionalKey(Schema.Int),
  stderrTail: Schema.optionalKey(Schema.String),
  failure: Schema.optionalKey(WakeFailure),
  detail: Schema.optionalKey(Schema.String),
}) {}

/** One run of a wake method, from a test or a real wake. */
export const WakeTry = Schema.Struct({
  at: Schema.DateTimeUtc,
  ok: Schema.Boolean,
  failure: Schema.optionalKey(Schema.Union([WakeFailure, Schema.Literal("send-failed")])),
  exitCode: Schema.optionalKey(Schema.Int),
  detail: Schema.optionalKey(Schema.String),
  output: Schema.optionalKey(Schema.String),
});
export type WakeTry = typeof WakeTry.Type;

/** A wake in flight or one that did not bring the machine back, shared by its wake group. */
export const WakeStatus = Schema.Struct({
  environmentId: EnvironmentId,
  members: Schema.Array(EnvironmentId),
  state: Schema.Literals(["waking", "failed"]),
  startedAt: Schema.DateTimeUtc,
  deadline: Schema.DateTimeUtc,
  failedAt: Schema.optionalKey(Schema.DateTimeUtc),
  failure: Schema.optionalKey(WakeTry),
});
export type WakeStatus = typeof WakeStatus.Type;

export const WakeStatusSnapshot = Schema.Struct({
  statuses: Schema.Array(WakeStatus),
  tries: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, last: WakeTry })),
});
export type WakeStatusSnapshot = typeof WakeStatusSnapshot.Type;

const WAKE_LEASE_ID_LIMIT = 128;
export const WakeKeepAwakeLease = Schema.Struct({
  leaseId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(WAKE_LEASE_ID_LIMIT)),
  release: Schema.optionalKey(Schema.Boolean),
});

type MessageDispatch = Extract<OrchestrationV2Command, { type: "message.dispatch" }>;

export const WakeStoredRelayCommand = OrchestrationV2Command.pipe(
  Schema.refine(
    (command): command is MessageDispatch =>
      command.type === "message.dispatch" &&
      command.createdBy === "user" &&
      (command.creationSource === "web" || command.creationSource === "mobile") &&
      command.attachments.length === 0 &&
      command.linkedSender === undefined &&
      command.senderThreadId === undefined &&
      command.scheduledTaskId === undefined &&
      command.delegatedCompletion === undefined &&
      command.guestMessageId === undefined &&
      command.context?.guest === undefined &&
      command.notification === undefined &&
      command.outputSchema === undefined &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active"),
    { expected: "an ordinary text message to an existing thread" },
  ),
);
export const WAKE_RELAY_TEXT_LIMIT = 200_000;
export const WakeRelayCommand = WakeStoredRelayCommand.check(
  Schema.makeFilter(
    (command) =>
      command.text.length <= WAKE_RELAY_TEXT_LIMIT &&
      command.text.trim().toLowerCase() !== "/logout" &&
      (command.deliveryIntent === undefined || command.deliveryIntent === "auto") &&
      command.idleCompaction === undefined &&
      command.restartContinuationOfRunId === undefined &&
      command.usageLimitContinuationOfRunId === undefined &&
      command.manualContinuationOfRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      command.steerFollowUpAfterRunOrdinal === undefined &&
      command.usageLimitRecoveryRequestId === undefined &&
      command.explicitQueue === undefined,
    { expected: "an ordinary bounded text message without run continuation or control commands" },
  ),
);
export type WakeRelayCommand = typeof WakeRelayCommand.Type;

/** Starts a new thread for the relayed message; the message itself comes from `command`. */
export const WakeRelayLaunch = OrchestrationV2ThreadLaunchInput.mapFields(
  ({ initialMessage: _, ...fields }) => fields,
).check(
  Schema.makeFilter(
    (launch) =>
      launch.reuseExistingThread !== true &&
      (launch.creationSource === undefined ||
        launch.creationSource === "web" ||
        launch.creationSource === "mobile"),
    { expected: "a new thread launch without its first message" },
  ),
);
export type WakeRelayLaunch = typeof WakeRelayLaunch.Type;

export const WakeRelayDelivery = Schema.Struct({
  command: WakeRelayCommand,
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  launch: Schema.optionalKey(WakeRelayLaunch),
}).check(
  Schema.makeFilter(
    ({ command, launch }) =>
      launch === undefined ||
      (launch.threadId === command.threadId && launch.commandId === command.commandId),
    { expected: "a launch for the relayed message's own thread" },
  ),
);
export type WakeRelayDelivery = typeof WakeRelayDelivery.Type;

export const WakeRelayEnqueue = Schema.Struct({
  targetEnvironmentId: EnvironmentId,
  command: WakeRelayCommand,
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  launch: Schema.optionalKey(WakeRelayLaunch),
  rawDraftText: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(WAKE_RELAY_TEXT_LIMIT))),
});
export type WakeRelayEnqueue = typeof WakeRelayEnqueue.Type;

export const WakeRelayItem = Schema.Struct({
  ...WakeRelayEnqueue.fields,
  command: WakeStoredRelayCommand,
  enqueuedAt: Schema.DateTimeUtc,
  lastWakeSentAt: Schema.NullOr(Schema.DateTimeUtc),
  wakeWindowEndedAt: Schema.NullOr(Schema.DateTimeUtc),
  deliveryStarted: Schema.Boolean,
  state: Schema.Union([
    Schema.Struct({ type: Schema.Literals(["waiting", "delivering"]) }),
    Schema.Struct({
      type: Schema.Literal("failed"),
      reason: Schema.Literals(["link-unavailable", "rejected", "expired"]),
      failedAt: Schema.optionalKey(Schema.DateTimeUtc),
    }),
  ]),
});
export type WakeRelayItem = typeof WakeRelayItem.Type;

/** Once a delivery attempt started, the target may hold the message unless it rejected it. */
export const canRestoreWakeRelayItem = (item: WakeRelayItem) =>
  !item.deliveryStarted || (item.state.type === "failed" && item.state.reason === "rejected");

export const WakeRelayClosure = Schema.Struct({
  commandId: CommandId,
  at: Schema.DateTimeUtc,
  outcome: Schema.Literals(["delivered", "cancelled", "expired"]),
});
export const WakeRelaySnapshot = Schema.Struct({
  items: Schema.Array(WakeRelayItem),
  closed: Schema.Array(WakeRelayClosure),
});
export type WakeRelaySnapshot = typeof WakeRelaySnapshot.Type;

export const WAKE_INFO_ROUTE = "/api/fork/wake/info";
export const WAKE_DELIVER_ROUTE = "/api/fork/wake-relay/deliver";

export const FORK_WAKE_METHODS = {
  list: "wake.targets.list",
  save: "wake.targets.save",
  remove: "wake.targets.remove",
  info: "wake.targets.info",
  send: "wake.send",
  enqueue: "wakeRelay.enqueue",
  cancel: "wakeRelay.cancel",
  retry: "wakeRelay.retry",
  nudge: "wakeRelay.nudge",
  subscribe: "wakeRelay.subscribe",
  test: "wake.targets.test",
  status: "wake.status.subscribe",
  lease: "wake.keepAwake.lease",
} as const;

const targetInput = Schema.Struct({ environmentId: EnvironmentId });
const itemInput = Schema.Struct({ commandId: CommandId });
const empty = Schema.Struct({});
const error = Schema.Union([WakeError, EnvironmentAuthorizationError]);

export const ForkWakeRpcGroup = RpcGroup.make(
  Rpc.make(FORK_WAKE_METHODS.list, { payload: empty, success: WakeTargets, error }),
  Rpc.make(FORK_WAKE_METHODS.save, { payload: WakeTarget, error }),
  Rpc.make(FORK_WAKE_METHODS.remove, { payload: targetInput, error }),
  Rpc.make(FORK_WAKE_METHODS.info, {
    // `live` when the caller is connected to the machine itself, so asking it wakes nothing.
    payload: Schema.Struct({ ...targetInput.fields, live: Schema.optionalKey(Schema.Boolean) }),
    success: WakeInfo,
    error,
  }),
  Rpc.make(FORK_WAKE_METHODS.send, { payload: targetInput, success: WakeReceipt, error }),
  Rpc.make(FORK_WAKE_METHODS.enqueue, { payload: WakeRelayEnqueue, error }),
  Rpc.make(FORK_WAKE_METHODS.cancel, { payload: itemInput, error }),
  Rpc.make(FORK_WAKE_METHODS.retry, { payload: itemInput, error }),
  Rpc.make(FORK_WAKE_METHODS.nudge, { payload: targetInput, error }),
  Rpc.make(FORK_WAKE_METHODS.subscribe, {
    payload: empty,
    success: WakeRelaySnapshot,
    error,
    stream: true,
  }),
  Rpc.make(FORK_WAKE_METHODS.test, { payload: WakeTarget, success: WakeTry, error }),
  Rpc.make(FORK_WAKE_METHODS.status, {
    payload: empty,
    success: WakeStatusSnapshot,
    error,
    stream: true,
  }),
  Rpc.make(FORK_WAKE_METHODS.lease, { payload: WakeKeepAwakeLease, error }),
);

/** Writes, guarded on the client as well as the server. */
export const FORK_WAKE_RPC_SCOPES = {
  [FORK_WAKE_METHODS.save]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.remove]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.send]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.enqueue]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.cancel]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.retry]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.nudge]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.test]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.lease]: AuthOrchestrationOperateScope,
} as const;

/** Reads: client guards apply only to commands, so only the server checks these. */
export const FORK_WAKE_READ_RPC_SCOPES = {
  [FORK_WAKE_METHODS.list]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.info]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.subscribe]: AuthAccessWriteScope,
  [FORK_WAKE_METHODS.status]: AuthAccessWriteScope,
} as const;

const relayWriteScopes = [AuthAccessWriteScope, AuthOrchestrationOperateScope] as const;
const forkWakeRequiredScopes = {
  [FORK_WAKE_METHODS.save]: [AuthAccessWriteScope, AuthTerminalOperateScope],
  [FORK_WAKE_METHODS.test]: [AuthAccessWriteScope, AuthTerminalOperateScope],
  [FORK_WAKE_METHODS.enqueue]: relayWriteScopes,
  [FORK_WAKE_METHODS.cancel]: relayWriteScopes,
  [FORK_WAKE_METHODS.retry]: relayWriteScopes,
  [FORK_WAKE_METHODS.nudge]: relayWriteScopes,
} as const;
const forkWakeReadRequiredScopes = {
  [FORK_WAKE_METHODS.subscribe]: [AuthAccessWriteScope, AuthOrchestrationReadScope],
} as const;

export function wakeRpcRequiredScopes(method: string) {
  return Object.hasOwn(forkWakeRequiredScopes, method)
    ? forkWakeRequiredScopes[method as keyof typeof forkWakeRequiredScopes]
    : undefined;
}

export function wakeReadRpcRequiredScopes(method: string) {
  return Object.hasOwn(forkWakeReadRequiredScopes, method)
    ? forkWakeReadRequiredScopes[method as keyof typeof forkWakeReadRequiredScopes]
    : undefined;
}
