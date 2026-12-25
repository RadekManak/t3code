import {
  FORK_WAKE_METHODS,
  WakeError,
  type WakeRelayEnqueue,
  type WakeTarget,
} from "@t3tools/contracts/rpc";
import { type CommandId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as EnvironmentWake from "./EnvironmentWake.ts";
import * as WakeRelay from "./WakeRelay.ts";

const missing = Effect.fail(new WakeError({ reason: "storage" }));

export const wakeRpcHandlers = (
  wake?: EnvironmentWake.EnvironmentWake["Service"],
  relay?: WakeRelay.WakeRelay["Service"],
) => ({
  [FORK_WAKE_METHODS.list]: () => wake?.list ?? missing,
  [FORK_WAKE_METHODS.save]: (input: WakeTarget) => wake?.save(input) ?? missing,
  [FORK_WAKE_METHODS.remove]: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    wake?.remove(environmentId) ?? missing,
  [FORK_WAKE_METHODS.info]: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    wake?.info(environmentId) ?? missing,
  [FORK_WAKE_METHODS.send]: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    wake?.wake(environmentId) ?? missing,
  [FORK_WAKE_METHODS.enqueue]: (input: WakeRelayEnqueue) => relay?.enqueue(input) ?? missing,
  [FORK_WAKE_METHODS.cancel]: ({ commandId }: { readonly commandId: CommandId }) =>
    relay?.cancel(commandId) ?? missing,
  [FORK_WAKE_METHODS.retry]: ({ commandId }: { readonly commandId: CommandId }) =>
    relay?.retry(commandId) ?? missing,
  [FORK_WAKE_METHODS.nudge]: ({ environmentId }: { readonly environmentId: EnvironmentId }) =>
    relay?.nudge(environmentId) ?? missing,
  [FORK_WAKE_METHODS.subscribe]: () => relay?.items ?? Stream.fromEffect(missing),
});

export const captureWakeRpcHandlers = Effect.gen(function* () {
  const wake = yield* Effect.serviceOption(EnvironmentWake.EnvironmentWake);
  const relay = yield* Effect.serviceOption(WakeRelay.WakeRelay);
  return wakeRpcHandlers(Option.getOrUndefined(wake), Option.getOrUndefined(relay));
});

export const wakeRpcAggregates = {
  [FORK_WAKE_METHODS.list]: "wake",
  [FORK_WAKE_METHODS.save]: "wake",
  [FORK_WAKE_METHODS.remove]: "wake",
  [FORK_WAKE_METHODS.info]: "wake",
  [FORK_WAKE_METHODS.send]: "wake",
  [FORK_WAKE_METHODS.enqueue]: "wakeRelay",
  [FORK_WAKE_METHODS.cancel]: "wakeRelay",
  [FORK_WAKE_METHODS.retry]: "wakeRelay",
  [FORK_WAKE_METHODS.nudge]: "wakeRelay",
  [FORK_WAKE_METHODS.subscribe]: "wakeRelay",
} as const;
