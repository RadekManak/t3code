import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type WakeReceipt } from "@t3tools/contracts/rpc";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as EnvironmentWake from "./EnvironmentWake.ts";

const WakeEnvironment = Tool.make("t3_environment_wake", {
  description:
    "Send a wake signal to a configured linked environment. Returns without waiting for it to come online.",
  parameters: Schema.Struct({ environmentId: EnvironmentId }),
  success: Schema.Struct({ sentAt: Schema.DateTimeUtc, via: EnvironmentId }) satisfies Schema.Codec<
    WakeReceipt,
    unknown
  >,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    EnvironmentWake.EnvironmentWake,
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
  ],
}).annotate(Tool.Title, "Wake a linked environment");

export const WakeToolkit = Toolkit.make(WakeEnvironment);

export const WakeHandlers = McpToolAccess.toLayer(WakeToolkit, {
  // A wake can run a host command, so it needs full access even under a lower policy ceiling.
  t3_environment_wake: McpToolAccess.writesEnvironment(({ environmentId }) =>
    EnvironmentWake.EnvironmentWake.pipe(
      Effect.flatMap((wake) => wake.wake(environmentId)),
      Effect.option,
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "Wake could not be sent. Check the linked environment's Wake settings.",
              }),
            ),
          onSome: Effect.succeed,
        }),
      ),
    ),
  ),
});
