import "../../../i18n/initializeI18n";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter";
import "../../../index.css";
import { SharedTooltipProvider } from "../../../components/ui/shared-tooltip";
import { I18nProvider } from "../../../i18n/I18nProvider";
import { startI18n, whenLocaleReady } from "../../../i18n/runtime";
import { refreshTheme } from "../../../hooks/useTheme";
import { AppAtomRegistryProvider } from "../../../rpc/atomRegistry";
import { SnapshotPage } from "./SnapshotPage";

/**
 * Timeline rows render router links (citations, automations), which throw without a router. This
 * one lives in memory and draws the snapshot at every path, so following a link keeps the page.
 */
function snapshotRouter() {
  const rootRoute = createRootRoute({ component: SnapshotPage });
  const anyPath = createRoute({ getParentRoute: () => rootRoute, path: "$" });
  return createRouter({
    routeTree: rootRoute.addChildren([anyPath]),
    history: createMemoryHistory(),
  });
}

const root = document.getElementById("t3-snapshot-root");
if (root) {
  refreshTheme();
  startI18n();
  void whenLocaleReady().then(() =>
    createRoot(root).render(
      <I18nProvider>
        <AppAtomRegistryProvider>
          <SharedTooltipProvider>
            <RouterProvider router={snapshotRouter()} />
          </SharedTooltipProvider>
        </AppAtomRegistryProvider>
      </I18nProvider>,
    ),
  );
}
