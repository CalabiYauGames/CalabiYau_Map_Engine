import { describe, expect, it } from "vitest";
import type { EditDrag } from "../editor/drag";
import { EDIT_GESTURE_BLOCKED_COMMANDS, historyAvailable, historyJumpAvailable } from "../editor/history";

describe("brush history guard", () => {
  it("blocks history while any gesture still has an uncommitted final state", () => {
    expect(historyAvailable(null)).toBe(true);
    expect(historyAvailable({ kind: "stroke", cell: [2, 3, 0], planeAxis: 2 })).toBe(false);
    expect(historyAvailable({ kind: "move", delta: [1, 0, 0] } as EditDrag)).toBe(false);
    expect(historyAvailable({
      kind: "region",
      box: { min: [1, 1, 1], max: [2, 2, 2] },
      moved: true,
      awaitingSecondPoint: false,
    })).toBe(false);
    expect(historyAvailable({
      kind: "face",
      box: { min: [1, 1, 1], max: [2, 2, 2] },
      face: { axis: 0, side: 1 },
    })).toBe(false);
  });

  it("blocks timeline jumps for every live gesture and a cooperative edit job", () => {
    const stroke: EditDrag = { kind: "stroke", cell: [2, 3, 0], planeAxis: 2 };
    expect(historyJumpAvailable(null, false)).toBe(true);
    expect(historyJumpAvailable(stroke, false)).toBe(false);
    expect(historyJumpAvailable({ kind: "move", delta: [1, 0, 0] } as EditDrag, false)).toBe(false);
    expect(historyJumpAvailable(null, true)).toBe(false);
    expect(historyJumpAvailable({ kind: "move", delta: [1, 0, 0] } as EditDrag, true)).toBe(false);
  });

  it("blocks every editor command that could observe or change a partial gesture", () => {
    expect(new Set(EDIT_GESTURE_BLOCKED_COMMANDS)).toEqual(new Set([
      "edit-mode",
      "tool-select", "tool-place", "tool-paint", "tool-erase", "tool-transform", "tool-connect",
      "transform-translate", "transform-rotate", "transform-scale",
      "editor-undo", "editor-redo", "editor-save",
      "editor-copy", "editor-cut", "editor-paste", "editor-duplicate", "editor-delete", "editor-cancel",
      "editor-rotate-clockwise", "editor-rotate-counterclockwise",
      "editor-move-left", "editor-move-right", "editor-move-forward", "editor-move-backward",
      "editor-move-up", "editor-move-down",
      "selection-parameters", "tower-module-settings",
      "region-apply",
    ]));
    expect(EDIT_GESTURE_BLOCKED_COMMANDS).not.toContain("help");
    expect(EDIT_GESTURE_BLOCKED_COMMANDS).not.toContain("home");
    expect(EDIT_GESTURE_BLOCKED_COMMANDS).not.toContain("camera-forward");
  });
});
