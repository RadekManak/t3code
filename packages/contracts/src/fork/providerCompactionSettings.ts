import * as Schema from "effect/Schema";
import { TrimmedString } from "../baseSchemas.ts";

import {
  InstanceIdleCompaction,
  INSTANCE_IDLE_COMPACTION_MODES,
  isInstanceIdleCompaction,
} from "../settings.ts";

export function makeProviderIdleCompactionSetting() {
  return Schema.optionalKey(InstanceIdleCompaction).pipe(
    Schema.annotateKey({
      title: "Compact idle threads",
      description:
        "Uses the cache lifetime the provider reports, or one T3 Code learns from your threads. Threads with neither are left alone.",
      providerSettingsForm: {
        control: "select",
        options: INSTANCE_IDLE_COMPACTION_MODES,
        clearWhenEmpty: "omit",
      },
    }),
  );
}

export const AntigravityAutoCompactWindowSetting = Schema.optionalKey(
  TrimmedString.check(Schema.isPattern(/^(?:|[1-9]\d{5}|1000000)$/)),
).pipe(
  Schema.annotateKey({
    title: "Auto-compact after",
    description:
      "Compact after 100,000 to 1,000,000 tokens. Leave empty to use the server environment override or Antigravity's default.",
    providerSettingsForm: { placeholder: "e.g. 300000", clearWhenEmpty: "omit" },
  }),
);

export function readIdleCompactionOverride(config: unknown) {
  const value =
    typeof config === "object" && config !== null
      ? Reflect.get(config, "idleCompaction")
      : undefined;
  return isInstanceIdleCompaction(value) ? value : undefined;
}
