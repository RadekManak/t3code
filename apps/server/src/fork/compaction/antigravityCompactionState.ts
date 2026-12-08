import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";

export const antigravityCompactionMetadata: NonNullable<
  AcpAdapterV2Flavor["updateNativeMetadata"]
> = (previous, update) => {
  const state = previous?.antigravityCompaction;
  switch (update.type) {
    case "commands": {
      const advertised = update.names.has("compact");
      return state === undefined || state.advertised === advertised
        ? previous
        : { ...previous, antigravityCompaction: { ...state, advertised } };
    }
    case "compacted": {
      const runId = update.runId ?? state?.runId;
      return runId === undefined
        ? previous
        : {
            ...previous,
            antigravityCompaction: {
              runId,
              advertised: state?.advertised ?? false,
              reportedUsage: false,
              minimumSinceCompaction: null,
            },
          };
    }
    case "usage": {
      const minimum = state?.minimumSinceCompaction;
      return state === undefined ||
        minimum === undefined ||
        (minimum !== null && minimum <= update.usedTokens)
        ? previous
        : {
            ...previous,
            antigravityCompaction: { ...state, minimumSinceCompaction: update.usedTokens },
          };
    }
    case "turn-settled": {
      const minimum = update.compactedByCommand
        ? (update.reportedTokens ?? null)
        : state?.minimumSinceCompaction;
      return {
        ...previous,
        antigravityCompaction: {
          runId: update.runId,
          advertised: update.commands?.has("compact") ?? false,
          reportedUsage: update.reportedTokens !== undefined,
          ...(minimum === undefined ? {} : { minimumSinceCompaction: minimum }),
        },
      };
    }
  }
};
