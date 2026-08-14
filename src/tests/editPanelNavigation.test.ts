import { describe, expect, it } from "vitest";
import { panelForEditState } from "../ui/editPanelNavigation";

describe("edit panel navigation", () => {
  it("switches into the editor and back to the workspace on transitions", () => {
    expect(panelForEditState(false, true, "maps")).toBe("edit");
    expect(panelForEditState(true, false, "edit")).toBe("maps");
  });

  it("repairs only a stale editor panel on initial load", () => {
    expect(panelForEditState(null, false, "edit")).toBe("maps");
    expect(panelForEditState(null, false, "maps")).toBeNull();
    expect(panelForEditState(null, false, "tools")).toBeNull();
  });

  it("does not reopen a panel without an edit-state change", () => {
    expect(panelForEditState(false, false, "tools")).toBeNull();
    expect(panelForEditState(true, true, "maps")).toBeNull();
  });
});
