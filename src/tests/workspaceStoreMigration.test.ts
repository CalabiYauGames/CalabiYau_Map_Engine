import { beforeEach, describe, expect, it } from "vitest";
import {
  CORRUPT_WORKSPACE_STORE_KEY,
  LEGACY_WORKSPACE_STORE_KEY,
  migrateWorkspacePersistedState,
  useWorkspaceStore,
  WORKSPACE_STORE_KEY,
} from "../state/workspaceStore";
import { workspaceDraftProjectId, type WorkspaceMapOrigin } from "../ui/workspace/workspaceMaps";

describe("workspace store V3 migration", () => {
  beforeEach(() => localStorage.clear());

  it("preserves V1 expansion state and clamps persisted geometry", () => {
    expect(migrateWorkspacePersistedState({
      maps: [],
      lastActiveSceneKey: null,
      expandedPaths: ["root", "root", 3, "root/child"],
      cameraViews: {},
      panelOpen: true,
      panelView: "edit",
      panelWidth: 9999,
      injected: "discard me",
    }, 1)).toEqual({
      maps: [],
      lastActiveSceneKey: null,
      expandedPaths: ["root", "root/child"],
      cameraViews: {},
      panelOpen: true,
      panelView: "edit",
      panelWidth: 420,
    });
  });

  it("keeps the selection column's manual state and clamps its width", () => {
    expect(migrateWorkspacePersistedState({
      selectionPanelOpen: false,
      selectionPanelWidth: 12,
    }, 2)).toEqual({ selectionPanelOpen: false, selectionPanelWidth: 240 });
    expect(migrateWorkspacePersistedState({ selectionPanelOpen: "yes", selectionPanelWidth: "wide" }, 2)).toEqual({});
  });

  it("drops corrupt and future UI state instead of guessing", () => {
    expect(migrateWorkspacePersistedState("bad", 1)).toEqual({});
    expect(migrateWorkspacePersistedState({ expandedPaths: ["x"] }, 99)).toEqual({});
  });

  it("keeps only valid per-project structure folding state", () => {
    expect(migrateWorkspacePersistedState({
      structureExpansion: {
        "project-one": {
          "group:structures": false,
          "object:gate": true,
          malformed: "yes",
        },
        malformed: [true],
      },
    }, 2)).toEqual({
      structureExpansion: {
        "project-one": {
          "group:structures": false,
          "object:gate": true,
        },
      },
    });
  });

  it("uses the independent V3 key", () => {
    useWorkspaceStore.getState().setPanelWidth(260);
    expect(localStorage.getItem(WORKSPACE_STORE_KEY)).not.toBeNull();
    expect(WORKSPACE_STORE_KEY).not.toBe(LEGACY_WORKSPACE_STORE_KEY);
    expect(localStorage.getItem(CORRUPT_WORKSPACE_STORE_KEY)).toBeNull();
  });

  it("accepts a validated persisted draft project id and keeps legacy drafts compatible", () => {
    const current: WorkspaceMapOrigin = {
      kind: "draft",
      directoryId: "root:projects",
      fileName: "unsaved.cugc",
      fileKind: "cugc",
      projectId: "project-draft-one",
    };
    const legacy: WorkspaceMapOrigin = {
      kind: "draft",
      directoryId: "root:projects",
      fileName: "legacy.cugc",
      fileKind: "cugc",
    };
    expect(workspaceDraftProjectId(current)).toBe("project-draft-one");
    expect(workspaceDraftProjectId(legacy)).toBeNull();
    expect(workspaceDraftProjectId({ ...current, projectId: "bad\0id" } as WorkspaceMapOrigin)).toBeNull();
  });
});
