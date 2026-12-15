import * as Schema from "effect/Schema";
import { TrimmedString } from "../baseSchemas.ts";

export const DEFAULT_CODEX_FLEX_RETRY_MINUTES = 20;

export const CodexFlexRetryMinutesSetting = Schema.optionalKey(
  TrimmedString.check(Schema.isPattern(/^(?:|0|[1-9]\d{0,2})$/)),
).pipe(
  Schema.annotateKey({
    title: "Flex retry window",
    description:
      "Minutes to keep retrying when OpenAI has no Flex capacity. 0 skips retrying. Leave empty for 20.",
    providerSettingsForm: {
      placeholder: String(DEFAULT_CODEX_FLEX_RETRY_MINUTES),
      clearWhenEmpty: "omit",
    },
  }),
);

const CODEX_FLEX_EXHAUSTED_OPTIONS = [
  { value: "fail", label: "Fail the turn" },
  { value: "standard", label: "Run on the Standard tier" },
] as const;

export const CodexFlexExhausted = Schema.Literals(
  CODEX_FLEX_EXHAUSTED_OPTIONS.map((option) => option.value),
);
export type CodexFlexExhausted = typeof CodexFlexExhausted.Type;

export const CodexFlexExhaustedSetting = Schema.optionalKey(CodexFlexExhausted).pipe(
  Schema.annotateKey({
    title: "When Flex stays unavailable",
    description: "What happens after the retry window.",
    providerSettingsForm: {
      control: "select",
      options: CODEX_FLEX_EXHAUSTED_OPTIONS,
      clearWhenEmpty: "omit",
    },
  }),
);
