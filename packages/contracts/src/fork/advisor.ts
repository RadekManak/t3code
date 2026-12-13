import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NodeId, ThreadId, TrimmedNonEmptyString, TrimmedString } from "../baseSchemas.ts";
import { ProviderOptionSelections } from "../model.ts";
import { ModelSelection } from "../modelSelection.ts";
import { ProviderInstanceId } from "../providerInstance.ts";

export const AdvisorCallers = Schema.Literals(["top-level", "all"]);
export type AdvisorCallers = typeof AdvisorCallers.Type;

/** What the advisor is told when Settings leave its prompt empty. */
export const DEFAULT_ADVISOR_PROMPT = [
  "You advise a lead coding agent that is in the middle of a long task. It asked you for a second opinion.",
  "Read its transcript and question, then answer with one concrete, actionable recommendation: what to try next and why, with the specific change, command or experiment.",
  "Point out mistakes, dead ends and assumptions the evidence contradicts. Say how confident you are and what result would change your mind.",
  "Be brief. Do not edit the lead's files or redo its work; the lead acts on your advice.",
].join("\n");

export const ADVISOR_LIMITS = {
  prompt: 20_000,
  question: 20_000,
  transcriptTokens: { minimum: 1_000, maximum: 64_000 },
  commandOutputChars: { minimum: 0, maximum: 20_000 },
} as const;

const AdvisorPrompt = TrimmedString.check(Schema.isMaxLength(ADVISOR_LIMITS.prompt));
const AdvisorTranscriptTokens = Schema.Int.check(Schema.isBetween(ADVISOR_LIMITS.transcriptTokens));
const AdvisorCommandOutputChars = Schema.Int.check(
  Schema.isBetween(ADVISOR_LIMITS.commandOutputChars),
);

export const AdvisorSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** The default advisor. Null leaves `consult_advisor` unusable until a call names a target. */
  target: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** The cheap model the advisor hands legwork to with `delegate_task`. */
  helper: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Empty uses the built-in prompt. Read on every consult. */
  prompt: AdvisorPrompt.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  transcriptTokens: AdvisorTranscriptTokens.pipe(
    Schema.withDecodingDefault(Effect.succeed(64_000)),
  ),
  commandOutputChars: AdvisorCommandOutputChars.pipe(
    Schema.withDecodingDefault(Effect.succeed(500)),
  ),
  callers: AdvisorCallers.pipe(Schema.withDecodingDefault(Effect.succeed("top-level" as const))),
  reuseWarmContext: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type AdvisorSettings = typeof AdvisorSettings.Type;

const DEFAULT_ADVISOR_SETTINGS: AdvisorSettings = Schema.decodeSync(AdvisorSettings)({});

/** Each patched field replaces the saved one; null clears a model. */
export const AdvisorSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  target: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  helper: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  prompt: Schema.optionalKey(AdvisorPrompt),
  transcriptTokens: Schema.optionalKey(AdvisorTranscriptTokens),
  commandOutputChars: Schema.optionalKey(AdvisorCommandOutputChars),
  callers: Schema.optionalKey(AdvisorCallers),
  reuseWarmContext: Schema.optionalKey(Schema.Boolean),
});
export type AdvisorSettingsPatch = typeof AdvisorSettingsPatch.Type;

export const resolveAdvisorSettings = (advisor: AdvisorSettings | undefined): AdvisorSettings =>
  advisor ?? DEFAULT_ADVISOR_SETTINGS;

export const applyAdvisorSettingsPatch = (
  advisor: AdvisorSettings | undefined,
  patch: AdvisorSettingsPatch,
): AdvisorSettings => ({ ...resolveAdvisorSettings(advisor), ...patch });

const AdvisorTarget = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  options: Schema.optional(ProviderOptionSelections),
});

export const ConsultAdvisorInput = Schema.Struct({
  question: TrimmedNonEmptyString.check(Schema.isMaxLength(ADVISOR_LIMITS.question)).annotate({
    description:
      "What you want advice on. Include the numbers, errors and facts that matter: the advisor sees older command output only truncated.",
  }),
  // Some providers send the whole target object as JSON text.
  target: Schema.optional(
    Schema.Union([AdvisorTarget, Schema.fromJsonString(AdvisorTarget)]).annotate({
      description: "Omit to use the advisor set in Settings.",
    }),
  ),
  clientRequestId: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type ConsultAdvisorInput = typeof ConsultAdvisorInput.Type;

export const ConsultAdvisorResult = Schema.Struct({
  status: Schema.Literals(["completed", "failed", "cancelled", "interrupted", "running"]),
  advice: Schema.NullOr(Schema.String),
  threadId: ThreadId,
  taskId: NodeId,
  link: Schema.String,
  /** warm: the advisor kept its context and got only what changed. cold: it started fresh. */
  context: Schema.Literals(["warm", "cold"]),
  next: Schema.optional(Schema.String),
});
export type ConsultAdvisorResult = typeof ConsultAdvisorResult.Type;
