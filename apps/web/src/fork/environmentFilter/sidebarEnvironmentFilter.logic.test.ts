import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildSidebarProjectSnapshots } from "~/sidebarProjectGrouping";
import type { Project } from "~/types";
import {
  filterProjectGroupsByEnvironment,
  scopeProjectKeysToEnvironments,
} from "./sidebarEnvironmentFilter.logic";

const laptop = EnvironmentId.make("env-laptop");
const server = EnvironmentId.make("env-server");
const repositoryIdentity = {
  canonicalKey: "github.com/example/shared",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/shared.git",
  },
};

function project(id: string, environmentId: EnvironmentId, shared: boolean): Project {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot: `/work/${id}`,
    repositoryIdentity: shared ? repositoryIdentity : null,
    defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

const groups = buildSidebarProjectSnapshots({
  projects: [
    project("shared-laptop", laptop, true),
    project("shared-server", server, true),
    project("server-only", server, false),
  ],
  settings: { sidebarProjectGroupingMode: "repository", sidebarProjectGroupingOverrides: {} },
  primaryEnvironmentId: laptop,
  resolveEnvironmentLabel: (environmentId) => environmentId,
});

describe("sidebar environment filter", () => {
  it("leaves the groups alone when every environment is shown", () => {
    expect(filterProjectGroupsByEnvironment(groups, new Set())).toBe(groups);
    expect(scopeProjectKeysToEnvironments(null, groups, new Set())).toBeNull();
  });

  it("hides a group whose projects all live in hidden environments", () => {
    const visible = filterProjectGroupsByEnvironment(groups, new Set([server]));
    expect(visible.map((group) => group.projectKey)).toEqual([repositoryIdentity.canonicalKey]);
  });

  it("moves a shared group onto a visible environment's project", () => {
    const [shared] = filterProjectGroupsByEnvironment(groups, new Set([laptop]));
    expect(shared?.projectKey).toBe(repositoryIdentity.canonicalKey);
    expect({ environmentId: shared?.environmentId, id: shared?.id }).toEqual({
      environmentId: server,
      id: ProjectId.make("shared-server"),
    });
    expect(shared?.memberProjectRefs).toEqual([
      { environmentId: server, projectId: ProjectId.make("shared-server") },
    ]);
  });

  it("scopes an unscoped list to the visible environments' projects", () => {
    const hidden = new Set([server]);
    const visible = filterProjectGroupsByEnvironment(groups, hidden);
    expect(scopeProjectKeysToEnvironments(null, visible, hidden)).toEqual(
      new Set([`${laptop}:shared-laptop`]),
    );
  });
});
