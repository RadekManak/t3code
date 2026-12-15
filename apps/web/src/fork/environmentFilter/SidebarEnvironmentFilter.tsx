import { EnvironmentId, type EnvironmentMachineKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { ServerIcon } from "lucide-react";

import { EnvironmentMachineIcon } from "~/components/EnvironmentMachineIcon";
import { SidebarHeaderIconButton } from "~/components/sidebar/SidebarThreadHeader";
import {
  Menu,
  MenuCheckboxItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "~/components/ui/menu";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { useEnvironmentIdentities } from "~/state/environments";
import {
  filterProjectGroupsByEnvironment,
  scopeProjectKeysToEnvironments,
} from "./sidebarEnvironmentFilter.logic";

// Kept apart from the upstream UI state so dropping this carry leaves that store untouched.
const HIDDEN_ENVIRONMENTS_KEY = "t3code:fork:sidebar-hidden-environments:v1";
const HiddenEnvironments = Schema.Array(EnvironmentId);
const NO_HIDDEN_ENVIRONMENTS: readonly EnvironmentId[] = [];

export type SidebarEnvironmentFilter = ReturnType<typeof useSidebarEnvironmentFilter>;

/**
 * Hidden environments stay stored while offline, so one that reconnects stays hidden;
 * environments this client has not seen before are shown.
 */
export function useSidebarEnvironmentFilter(allProjectGroups: readonly SidebarProjectSnapshot[]) {
  const environments = useEnvironmentIdentities();
  const [stored, setStored] = useLocalStorage(
    HIDDEN_ENVIRONMENTS_KEY,
    NO_HIDDEN_ENVIRONMENTS,
    HiddenEnvironments,
  );
  const hidden: ReadonlySet<EnvironmentId> = new Set(
    environments.flatMap(({ environmentId }) =>
      stored.includes(environmentId) ? [environmentId] : [],
    ),
  );
  const projectGroups = filterProjectGroupsByEnvironment(allProjectGroups, hidden);
  return {
    environments,
    hidden,
    projectGroups,
    scopeProjectKeys: (scopedProjectKeys: ReadonlySet<string> | null) =>
      scopeProjectKeysToEnvironments(scopedProjectKeys, projectGroups, hidden),
    visibleEnvironmentIds: (environmentIds: readonly EnvironmentId[]) =>
      hidden.size === 0 ? environmentIds : environmentIds.filter((id) => !hidden.has(id)),
    setShown: (environmentId: EnvironmentId, shown: boolean) =>
      setStored((current) => [
        ...current.filter((id) => id !== environmentId),
        ...(shown ? [] : [environmentId]),
      ]),
    showAll: () => setStored(NO_HIDDEN_ENVIRONMENTS),
  };
}

export function SidebarEnvironmentFilterMenu(props: {
  readonly filter: SidebarEnvironmentFilter;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly onChange: () => void;
}) {
  const gt = useGT();
  const { environments, hidden } = props.filter;
  if (environments.length < 2 && hidden.size === 0) return null;
  const shownCount = environments.length - hidden.size;
  const label =
    hidden.size === 0
      ? gt`Environments`
      : gt`Environments: ${{ shown: shownCount }} of ${{ total: environments.length }} shown`;
  return (
    <Menu>
      <MenuTrigger render={<SidebarHeaderIconButton label={label} />}>
        <span className="relative flex shrink-0">
          <ServerIcon aria-hidden className="size-4" />
          {hidden.size > 0 ? (
            <span
              aria-hidden
              className="pointer-events-none absolute -right-1 -bottom-1 size-2 rounded-full bg-primary ring-2 ring-sidebar"
            />
          ) : null}
        </span>
      </MenuTrigger>
      <MenuPopup align="start" className="max-w-[min(18rem,var(--available-width))]">
        <MenuCheckboxItem
          checked={hidden.size === 0}
          onCheckedChange={(checked) => {
            if (!checked) return;
            props.filter.showAll();
            props.onChange();
          }}
        >
          <T>All environments</T>
        </MenuCheckboxItem>
        <MenuSeparator />
        {environments.map(({ environmentId, label: environmentLabel }) => (
          <MenuCheckboxItem
            key={environmentId}
            checked={!hidden.has(environmentId)}
            onCheckedChange={(checked) => {
              props.filter.setShown(environmentId, checked);
              props.onChange();
            }}
          >
            <span className="flex min-w-0 items-center gap-2">
              <EnvironmentMachineIcon
                aria-hidden
                kind={props.environmentMachineById.get(environmentId) ?? "server"}
                className="size-3.5 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 flex-1 truncate">{environmentLabel}</span>
              {environmentId === props.primaryEnvironmentId ? (
                <span className="shrink-0 text-xs text-muted-foreground">
                  <T>This machine</T>
                </span>
              ) : null}
            </span>
          </MenuCheckboxItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
