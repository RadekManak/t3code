import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";

import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";

/** Who `/mcp` offers `consult_advisor` to this request; unset while the advisor is off. */
export const advisorCallers = (settings: Pick<ServerSettings, "advisor">) =>
  settings.advisor?.enabled === true ? settings.advisor.callers : undefined;

/** `McpSchema.EnabledWhen`: threads only, while the advisor is on, and under "top-level" no delegated children. */
export const hiddenWithoutAdvisor = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  if (scope?.thread === undefined || scope.advisor === undefined) return false;
  return scope.advisor === "all" || scope.thread.subagent !== true;
};
