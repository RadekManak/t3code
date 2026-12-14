import "../../../i18n/initializeI18n";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "../../../index.css";
import { SharedTooltipProvider } from "../../../components/ui/shared-tooltip";
import { I18nProvider } from "../../../i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "../../../i18n/runtime";
import { refreshTheme } from "../../../hooks/useTheme";
import { AppAtomRegistryProvider } from "../../../rpc/atomRegistry";
import { SnapshotPage } from "./SnapshotPage";

const root = document.getElementById("t3-snapshot-root");
if (root) {
  refreshTheme();
  startI18n();
  void whenLocaleReady().then(() =>
    createRoot(root).render(
      <I18nProvider>
        <AppAtomRegistryProvider>
          <SharedTooltipProvider>
            <SnapshotPage />
          </SharedTooltipProvider>
        </AppAtomRegistryProvider>
      </I18nProvider>,
    ),
  );
}
