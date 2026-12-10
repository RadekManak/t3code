import { ConsultAdvisorInput, ConsultAdvisorResult } from "@t3tools/contracts/settings";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { hiddenWithoutAdvisor } from "./advisorAccess.ts";
import { AdvisorService } from "./AdvisorService.ts";

const ConsultAdvisorTool = Tool.make("consult_advisor", {
  description:
    "Ask another model for advice. It reads a trimmed copy of this thread, so put the numbers and facts that matter in `question`. Quick advice comes back here; slower advice wakes this thread.",
  parameters: ConsultAdvisorInput,
  success: ConsultAdvisorResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    AdvisorService,
  ],
})
  .annotate(Tool.Title, "Consult the advisor")
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, hiddenWithoutAdvisor);

export const AdvisorToolkit = Toolkit.make(ConsultAdvisorTool);

export const AdvisorHandlers = McpToolAccess.toLayer(AdvisorToolkit, {
  consult_advisor: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const advisor = yield* AdvisorService;
      return yield* advisor.consult(scope, input);
    }),
  ),
});
