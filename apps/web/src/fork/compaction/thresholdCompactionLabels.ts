import {
  THRESHOLD_COMPACTION_PREFIX,
  thresholdCompactionTokenCount,
} from "@t3tools/shared/fork/compactionMessage";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { getLocale, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export function thresholdCompactionLabels(messageId: string, resolve: MessageResolver) {
  if (!messageId.startsWith(THRESHOLD_COMPACTION_PREFIX)) return undefined;
  const count = thresholdCompactionTokenCount(messageId);
  const title =
    count === undefined
      ? resolve(msg("Auto-compacted at the context limit"))
      : resolve(
          msg`Auto-compacted at ${{ tokens: formatTokens(count, getLocale()) }} tokens`,
        );
  return { title, compacting: resolve(msg("Compacting at the context limit…")) };
}
