import { msg } from "gt-react";

import type { SettingsSearchItem } from "../../components/settings/settingsSearch";

export const ADVISOR_SETTINGS_SEARCH_ITEMS = [
  {
    id: "advisor-enabled",
    title: msg("Consult an advisor model"),
    to: "/settings/chat",
    searchTerms: [msg("advisor second opinion consult_advisor ask another model")],
  },
  { id: "advisor-model", title: msg("Advisor model"), to: "/settings/chat" },
  { id: "advisor-helper", title: msg("Helper model for the advisor"), to: "/settings/chat" },
  { id: "advisor-prompt", title: msg("Advisor prompt"), to: "/settings/chat" },
  {
    id: "advisor-transcript-tokens",
    title: msg("Thread history the advisor reads"),
    to: "/settings/chat",
  },
  { id: "advisor-command-output", title: msg("Command output per command"), to: "/settings/chat" },
  { id: "advisor-callers", title: msg("Who can consult the advisor"), to: "/settings/chat" },
  {
    id: "advisor-reuse-warm",
    title: msg("Reuse the advisor's warm context"),
    to: "/settings/chat",
  },
] as const satisfies ReadonlyArray<SettingsSearchItem>;
