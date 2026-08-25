import { PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import {
  cameraRelativeMoveDelta,
  effectiveMoveStep,
  matchedMoveDelta,
  moveStepLabel,
  MOVE_COMMANDS,
  normalizeMoveStep,
  scaledMoveDelta,
} from "../editor/moveCommands";

describe("camera-relative editor movement", () => {
  it("keeps the historical mapping from the default diagonal view", () => {
    const forward = { x: -1, y: -1, z: -1 };
    expect(cameraRelativeMoveDelta([1, 0, 0], forward)).toEqual([1, 0, 0]);
    expect(cameraRelativeMoveDelta([-1, 0, 0], forward)).toEqual([-1, 0, 0]);
    expect(cameraRelativeMoveDelta([0, 1, 0], forward)).toEqual([0, 1, 0]);
    expect(cameraRelativeMoveDelta([0, -1, 0], forward)).toEqual([0, -1, 0]);
  });

  it("rotates all four arrow directions with the camera heading", () => {
    const forward = { x: -1, y: 0, z: 0 };
    const expected = new Map([
      ["editor-move-left", [0, -1, 0]],
      ["editor-move-right", [0, 1, 0]],
      ["editor-move-forward", [1, 0, 0]],
      ["editor-move-backward", [-1, 0, 0]],
    ]);
    for (const [command] of MOVE_COMMANDS.slice(0, 4)) {
      expect(matchedMoveDelta((candidate) => candidate === command, MOVE_COMMANDS, forward))
        .toEqual(expected.get(command));
    }
  });

  it.each([
    [{ x: 0, y: 0, z: -1 }, [0, 1, 0], [1, 0, 0]],
    [{ x: -1, y: 0, z: 0 }, [1, 0, 0], [0, -1, 0]],
    [{ x: 0, y: 0, z: 1 }, [0, -1, 0], [-1, 0, 0]],
    [{ x: 1, y: 0, z: 0 }, [-1, 0, 0], [0, 1, 0]],
  ] as const)("maps cardinal camera heading %# onto screen up and left", (forward, up, left) => {
    expect(cameraRelativeMoveDelta([0, 1, 0], forward)).toEqual(up);
    expect(cameraRelativeMoveDelta([1, 0, 0], forward)).toEqual(left);
  });

  it("keeps layer movement vertical and stabilizes a straight-down camera", () => {
    const vertical = { x: 0, y: -1, z: 0 };
    expect(cameraRelativeMoveDelta([0, 0, 1], vertical)).toEqual([0, 0, 1]);
    expect(cameraRelativeMoveDelta([0, 0, -1], vertical)).toEqual([0, 0, -1]);
    expect(cameraRelativeMoveDelta([0, 1, 0], vertical)).toEqual([0, 1, 0]);
    expect(cameraRelativeMoveDelta([0, 1, 0], { x: 1e-5, y: -1, z: -2e-5 }))
      .toEqual([0, 1, 0]);

    const camera = new PerspectiveCamera();
    camera.position.set(0, 10, 0);
    camera.lookAt(0, 0, 0);
    expect(cameraRelativeMoveDelta([0, 1, 0], camera.getWorldDirection(new Vector3())))
      .toEqual([0, 1, 0]);
  });

  it("scales all six directions to exact hundredth-cell steps", () => {
    for (const [, delta] of MOVE_COMMANDS) {
      expect(scaledMoveDelta([...delta], 2.75)).toEqual(delta.map((axis) => axis * 2.75));
      expect(scaledMoveDelta([...delta], 0.29)).toEqual(delta.map((axis) => axis * 0.29));
    }
  });

  it.each([
    [0.49, 0],
    [0.5, 1],
    [1.25, 1],
    [1.5, 2],
  ])("makes a compact selection's persisted step explicit for %s", (configured, actual) => {
    expect(effectiveMoveStep(configured, true)).toBe(actual);
    expect(scaledMoveDelta([1, -1, 0], configured, true)).toEqual([actual, -actual, 0]);
    expect(effectiveMoveStep(configured, false)).toBe(configured);
  });

  it("normalizes malformed, over-precise, and out-of-range steps", () => {
    expect(normalizeMoveStep(1.005)).toBe(1.01);
    expect(normalizeMoveStep("2.349")).toBe(2.35);
    expect(normalizeMoveStep(0)).toBe(0.01);
    expect(normalizeMoveStep(999)).toBe(256);
    expect(normalizeMoveStep(Number.NaN)).toBe(1);
    expect(moveStepLabel(3.5)).toBe("3.50");
  });
});
