import { afterEach, describe, expect, it } from "vitest";
import { useWorkspaceStore } from "../state/workspaceStore";

afterEach(() => {
  useWorkspaceStore.setState({ panelOpen: true, panelView: "maps" });
  localStorage.clear();
});

describe("side panel state", () => {
  it("opens a requested panel even when it is already selected", () => {
    useWorkspaceStore.setState({ panelOpen: false, panelView: "edit" });
    useWorkspaceStore.getState().openPanel("edit");
    expect(useWorkspaceStore.getState()).toMatchObject({ panelOpen: true, panelView: "edit" });
    useWorkspaceStore.getState().openPanel("edit");
    expect(useWorkspaceStore.getState()).toMatchObject({ panelOpen: true, panelView: "edit" });
  });

  it("keeps explicit activity-button toggling separate", () => {
    useWorkspaceStore.setState({ panelOpen: true, panelView: "maps" });
    useWorkspaceStore.getState().showPanel("maps");
    expect(useWorkspaceStore.getState().panelOpen).toBe(false);
  });
});
