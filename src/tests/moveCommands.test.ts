import { PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { cameraRelativeMoveDelta, matchedMoveDelta, MOVE_COMMANDS } from "../editor/moveCommands";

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
});
