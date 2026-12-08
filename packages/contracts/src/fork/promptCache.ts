import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt } from "../baseSchemas.ts";

export const PromptCacheRequest = Schema.Struct({
  startedAt: Schema.String,
  inputTokens: NonNegativeInt,
  cacheReadTokens: NonNegativeInt,
  model: Schema.String,
  route: Schema.String,
});
export type PromptCacheRequest = typeof PromptCacheRequest.Type;

export const PromptCacheDeadline = Schema.Struct({
  expiresAt: Schema.String,
  lifetimeMs: PositiveInt,
  source: Schema.Literals(["reported", "learned"]),
  sampleCount: Schema.optionalKey(NonNegativeInt),
});
export type PromptCacheDeadline = typeof PromptCacheDeadline.Type;

export const PromptCacheStatus = Schema.Literals(["off", "onHover", "beforeExpiry"]);
