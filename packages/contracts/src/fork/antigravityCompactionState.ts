import * as Schema from "effect/Schema";
import { NonNegativeInt, RunId } from "../baseSchemas.ts";

export const AntigravityCompactionState = Schema.Struct({
  runId: RunId,
  advertised: Schema.Boolean,
  reportedUsage: Schema.Boolean,
  minimumSinceCompaction: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});
