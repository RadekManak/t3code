import type { EnvironmentId } from "@t3tools/contracts";

import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";

/**
 * Drops hidden environments' members from each group, and groups left with none.
 * A group whose representative is hidden takes its first visible member's place,
 * so opening or starting a thread in the folder lands in a visible environment.
 */
export function filterProjectGroupsByEnvironment(
  groups: readonly SidebarProjectSnapshot[],
  hidden: ReadonlySet<EnvironmentId>,
): readonly SidebarProjectSnapshot[] {
  if (hidden.size === 0) return groups;
  return groups.flatMap((group): SidebarProjectSnapshot[] => {
    const memberProjects = group.memberProjects.filter(
      (member) => !hidden.has(member.environmentId),
    );
    const memberProjectRefs = group.memberProjectRefs.filter(
      (ref) => !hidden.has(ref.environmentId),
    );
    if (
      memberProjects.length === group.memberProjects.length &&
      memberProjectRefs.length === group.memberProjectRefs.length
    ) {
      return [group];
    }
    const [first] = memberProjects;
    if (!first) return [];
    return [
      {
        ...group,
        ...(hidden.has(group.environmentId) ? first : null),
        projectKey: group.projectKey,
        displayName: group.displayName,
        pinned: group.pinned,
        archived: group.archived,
        groupedProjectCount: memberProjects.length,
        memberProjects,
        memberProjectRefs,
      },
    ];
  });
}

/** With no project chosen, a filter still scopes the list to the visible groups' projects. */
export function scopeProjectKeysToEnvironments(
  scopedProjectKeys: ReadonlySet<string> | null,
  visibleGroups: readonly SidebarProjectSnapshot[],
  hidden: ReadonlySet<EnvironmentId>,
): ReadonlySet<string> | null {
  if (hidden.size === 0 || scopedProjectKeys !== null) return scopedProjectKeys;
  return new Set(
    visibleGroups.flatMap((group) =>
      group.memberProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`),
    ),
  );
}
