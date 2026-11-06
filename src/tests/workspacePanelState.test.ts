import { afterEach, describe, expect, it } from "vitest";
import {
  clampSelectionPanelWidth,
  SELECTION_PANEL_DEFAULT_WIDTH,
  SELECTION_PANEL_MAX_WIDTH,
  SELECTION_PANEL_MIN_WIDTH,
  useWorkspaceStore,
} from "../state/workspaceStore";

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

describe("selection panel state", () => {
  afterEach(() => {
    useWorkspaceStore.setState({ selectionPanelOpen: true, selectionPanelWidth: SELECTION_PANEL_DEFAULT_WIDTH });
  });

  it("is expanded and collapsed only by hand, independently of the workspace column", () => {
    expect(useWorkspaceStore.getState().selectionPanelOpen).toBe(true);
    useWorkspaceStore.getState().setSelectionPanelOpen(false);
    expect(useWorkspaceStore.getState()).toMatchObject({ selectionPanelOpen: false, panelOpen: true });
    useWorkspaceStore.getState().showPanel("maps");
    expect(useWorkspaceStore.getState()).toMatchObject({ selectionPanelOpen: false, panelOpen: false });
    useWorkspaceStore.getState().setSelectionPanelOpen(true);
    expect(useWorkspaceStore.getState().selectionPanelOpen).toBe(true);
  });

  it("clamps its width", () => {
    useWorkspaceStore.getState().setSelectionPanelWidth(10);
    expect(useWorkspaceStore.getState().selectionPanelWidth).toBe(SELECTION_PANEL_MIN_WIDTH);
    useWorkspaceStore.getState().setSelectionPanelWidth(9999);
    expect(useWorkspaceStore.getState().selectionPanelWidth).toBe(SELECTION_PANEL_MAX_WIDTH);
    expect(clampSelectionPanelWidth(Number.NaN)).toBe(SELECTION_PANEL_DEFAULT_WIDTH);
  });
});
