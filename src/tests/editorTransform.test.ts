// @vitest-environment node
import { describe, expect, it } from "vitest";
import { cellAt, cellFromHit, cellFromLocation, cellLocation, cellOrigin, clampCell, isCellAligned, withinGrid } from "../editor/cells";
import {
  compactRotationIndex,
  normalizeAngle,
  quaternionToUeRotation,
  sceneToUeLocation,
  signedAngle,
  swapScaleAxes,
  ueLocationToScene,
  ueRotationToQuaternion,
  type Quaternion,
} from "../editor/transform";
import {
  actorFromRecord,
  actorRotation,
  mirrorSlopeHorizontalTransform,
  normalizeTransform,
  promoteTransform,
  rotateTransform,
  scenePlacement,
  transformForMode,
  transformCapabilities,
  withRotation,
  withScale,
  type EditorTransform,
} from "../editor/actors";
import type { ActorRecord } from "../api/contracts";

const ROTATIONS: [number, number, number][] = [
  [0, 0, 0],
  [0, 90, 0],
  [0, 180, 0],
  [0, 270, 0],
  [0, 45, 0],
  [30, 0, 0],
  [0, 0, 30],
  [12, 34, 56],
  [-15, 200, -75],
  [89, 10, 5],
];

const GRID = { x: 128, y: 128, z: 128 };

function close(actual: readonly number[], expected: readonly number[], digits = 9): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], digits));
}

describe("the editor's scene transform", () => {
  it("uses the renderer's mirrored, Y-up metre basis", () => {
    close(ueLocationToScene([0, 0, 0]), [0, 0, 0], 12);
    expect(ueLocationToScene([50, 50, 0])).toEqual([-0.5, 0, -0.5]);
    expect(ueLocationToScene([12750, -600, 250])).toEqual([-127.5, 2.5, 6]);
    expect(swapScaleAxes([1, 2, 3])).toEqual([1, 3, 2]);
  });

  it("maps compact quarter turns to stable scene quaternions", () => {
    close(ueRotationToQuaternion([0, 0, 0]), [0, 0, 0, 1], 12);
    close(ueRotationToQuaternion([0, 90, 0]), [0, -Math.SQRT1_2, 0, Math.SQRT1_2], 12);
    close(ueRotationToQuaternion([0, 180, 0]), [0, -1, 0, 0], 12);
    close(ueRotationToQuaternion([0, 270, 0]), [0, Math.SQRT1_2, 0, Math.SQRT1_2], 12);
  });
});

describe("inverting the transform", () => {
  it("recovers every rotation it was given", () => {
    for (const rotation of ROTATIONS) {
      const recovered = quaternionToUeRotation(ueRotationToQuaternion(rotation));
      close(recovered, [signedAngle(rotation[0]), normalizeAngle(rotation[1]), signedAngle(rotation[2])], 6);
    }
  });

  it("gives a straight-up rotation entirely to yaw", () => {
    // Pitch at the pole leaves yaw and roll turning about one axis, so there is
    // no unique answer; the convention has to be stated, and this is it.
    const [pitch, , roll] = quaternionToUeRotation(ueRotationToQuaternion([90, 40, 25]));
    expect(pitch).toBeCloseTo(90, 6);
    expect(roll).toBe(0);
  });

  it("recovers positions exactly for values that came from a cell", () => {
    for (const cell of [[0, 0, 0], [1, 2, 3], [127, 127, 127], [300, 4, 9]] as [number, number, number][]) {
      expect(sceneToUeLocation(ueLocationToScene(cellLocation(cell)))).toEqual(cellLocation(cell));
    }
  });

  it("names the compact rotation index only for a bare quarter turn", () => {
    expect(compactRotationIndex([0, 0, 0])).toBe(0);
    expect(compactRotationIndex([0, 270, 0])).toBe(3);
    expect(compactRotationIndex([0, -90, 0])).toBe(3);
    expect(compactRotationIndex([0, 45, 0])).toBeNull();
    expect(compactRotationIndex([10, 90, 0])).toBeNull();
    expect(compactRotationIndex([0, 90, 10])).toBeNull();
  });
});

describe("the cell grid", () => {
  it("puts a cell's origin exactly where the compact transform does", () => {
    for (const cell of [[0, 0, 0], [5, 6, 7], [127, 0, 42]] as [number, number, number][]) {
      expect(cellOrigin(cell)).toEqual(ueLocationToScene(cellLocation(cell)));
    }
  });

  it("round-trips a point anywhere inside a cell", () => {
    const cell: [number, number, number] = [12, 34, 5];
    for (const [dx, dy, dz] of [[0.01, 0.01, 0.01], [0.5, 0.5, 0.5], [0.99, 0.99, 0.99]]) {
      // The box is x in [-(cx+1), -cx], y in [cz, cz+1], z in [-(cy+1), -cy].
      expect(cellAt({ x: -(cell[0] + dx), y: cell[2] + dz, z: -(cell[1] + dy) })).toEqual(cell);
    }
  });

  it("resolves a hit on a shared face to both of its cells", () => {
    // The top face of cell (3, 4, 5): y = 6, normal +Y.
    const point = { x: -3.5, y: 6, z: -4.5 };
    const normal = { x: 0, y: 1, z: 0 };
    expect(cellFromHit(point, normal, "hit")).toEqual([3, 4, 5]);
    expect(cellFromHit(point, normal, "adjacent")).toEqual([3, 4, 6]);
    // And the -X face of the same cell, which is +X in the scene.
    const side = { x: -3, y: 5.5, z: -4.5 };
    expect(cellFromHit(side, { x: 1, y: 0, z: 0 }, "hit")).toEqual([3, 4, 5]);
    expect(cellFromHit(side, { x: 1, y: 0, z: 0 }, "adjacent")).toEqual([2, 4, 5]);
  });

  it("knows which locations are on the grid", () => {
    expect(isCellAligned([50, 50, 0])).toBe(true);
    expect(isCellAligned([12750, 12750, 12700])).toBe(true);
    expect(isCellAligned([12.5, 50, 0])).toBe(false);
    expect(cellFromLocation([1050, 1150, 1200])).toEqual([10, 11, 12]);
  });

  it("clamps into the buildable volume", () => {
    expect(withinGrid([0, 0, 0], GRID)).toBe(true);
    expect(withinGrid([128, 0, 0], GRID)).toBe(false);
    expect(withinGrid([0, 0, -1], GRID)).toBe(false);
    expect(clampCell([-5, 999, 3], GRID)).toEqual([0, 127, 3]);
  });
});

describe("the actor's authoring form", () => {
  function record(overrides: Partial<ActorRecord>): ActorRecord {
    return {
      recordIndex: 0,
      actorId: 0,
      itemId: 1,
      transformMode: 1,
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      scale: [1, 1, 1],
      color: [1, 1, 1],
      hasColor: false,
      ...overrides,
    };
  }

  it("reads a compact record back as a cell and a quarter turn", () => {
    const cell: [number, number, number] = [10, 11, 12];
    const actor = actorFromRecord(record({
      transformMode: 1,
      position: cellOrigin(cell),
      quaternion: ueRotationToQuaternion([0, 270, 0]) as Quaternion,
      hasColor: true,
      color: [200 / 255, 100 / 255, 50 / 255],
    }));
    expect(actor.transform).toEqual({ mode: 1, cell, rotationIndex: 3 });
    expect(actor.color).toEqual([Math.fround(200 / 255), Math.fround(100 / 255), Math.fround(50 / 255)]);
  });

  it("reads a free record back in Unreal's own units", () => {
    const actor = actorFromRecord(record({
      transformMode: 2,
      position: ueLocationToScene([1234.5, -600, 250]),
      quaternion: ueRotationToQuaternion([0, 45, 0]) as Quaternion,
      scale: swapScaleAxes([1, 2, 0.5]),
    }));
    expect(actor.transform.mode).toBe(2);
    if (actor.transform.mode !== 2) throw new Error("unreachable");
    close(actor.transform.location, [1234.5, -600, 250], 6);
    close(actor.transform.scale, [1, 2, 0.5], 9);
    close(actor.transform.rotation, [0, 45, 0], 6);
  });

  it("reads an integer-scale record without carrying rotation into the editor", () => {
    const actor = actorFromRecord(record({
      transformMode: 3,
      position: ueLocationToScene([1234.5, -600.25, 250.75]),
      quaternion: ueRotationToQuaternion([20, 45, -15]) as Quaternion,
      scale: swapScaleAxes([2.9, 300.8, -4.2]),
    }));
    expect(actor.transform.mode).toBe(3);
    if (actor.transform.mode !== 3) throw new Error("unreachable");
    close(actor.transform.location, [1234.5, -600.25, 250.75], 9);
    expect(actor.transform.scale).toEqual([2, 255, 0]);
    expect(actorRotation(actor.transform)).toEqual([0, 0, 0]);

    const placement = scenePlacement(actor.transform);
    close(placement.quaternion, ueRotationToQuaternion([0, 0, 0]), 12);
    expect(placement.scale).toEqual([2, 0, 255]);
  });

  it("puts an authored actor back exactly where it was read from", () => {
    const cell: [number, number, number] = [7, 8, 9];
    const placement = scenePlacement({ mode: 1, cell, rotationIndex: 2 });
    expect(placement.position).toEqual(ueLocationToScene(cellLocation(cell)));
    close(placement.quaternion, ueRotationToQuaternion([0, 180, 0]), 12);
    expect(placement.scale).toEqual([1, 1, 1]);
  });

  it("keeps persistence modes explicit while enforcing their native limits", () => {
    expect(normalizeTransform({ mode: 1, cell: [3.49, 4.51, 5.2], rotationIndex: 5 })).toEqual({
      mode: 1,
      cell: [3, 5, 5],
      rotationIndex: 1,
    });

    const free = promoteTransform({ mode: 1, cell: [3, 4, 5], rotationIndex: 1 });
    expect(free).toEqual({ mode: 2, location: [350, 450, 500], scale: [1, 1, 1], rotation: [0, 90, 0] });
    expect(normalizeTransform(free)).toBe(free);

    expect(normalizeTransform({ mode: 3, location: [12.5, 50, 0], scale: [1.9, -2.4, 999] })).toEqual({
      mode: 3,
      location: [12.5, 50, 0],
      scale: [1, 0, 255],
    });
  });

  it("re-expresses transforms in the native item's persistence mode", () => {
    const free: EditorTransform = {
      mode: 2,
      location: [349, 451, 525],
      scale: [2.9, -2.4, 999],
      rotation: [0, 90, 0],
    };
    expect(transformForMode(free, 1)).toEqual({ mode: 1, cell: [3, 4, 5], rotationIndex: 1 });
    expect(transformForMode({ ...free, rotation: [10, 90, 0] }, 1)).toEqual({
      mode: 1,
      cell: [3, 4, 5],
      rotationIndex: 0,
    });
    expect(transformForMode(free, 3)).toEqual({
      mode: 3,
      location: [349, 451, 525],
      scale: [2, 0, 255],
    });

    const compact: EditorTransform = { mode: 1, cell: [3, 4, 5], rotationIndex: 3 };
    expect(transformForMode(compact, 2)).toEqual({
      mode: 2,
      location: [350, 450, 500],
      scale: [1, 1, 1],
      rotation: [0, 270, 0],
    });
  });

  it("allows only values the actor's native record mode can save", () => {
    const compact: EditorTransform = { mode: 1, cell: [3, 4, 5], rotationIndex: 2 };
    expect(withScale(compact, [8.5, 0, 3])).toBe(compact);
    expect(withRotation(compact, [0, 270, 0])).toEqual({ ...compact, rotationIndex: 3 });
    expect(withRotation(compact, [0, -90, 0])).toEqual({ ...compact, rotationIndex: 3 });
    expect(withRotation(compact, [0, 450, 0])).toEqual({ ...compact, rotationIndex: 1 });
    expect(withRotation(compact, [10, 90, 0])).toBe(compact);
    expect(withRotation(compact, [0, 90, 5])).toBe(compact);
    expect(withRotation(compact, [0, -45, 0])).toBe(compact);
    expect(withRotation(compact, [0, 405, 0])).toBe(compact);
    expect(withRotation(compact, [0, 719, 0])).toBe(compact);

    const integerScale: EditorTransform = { mode: 3, location: [12.5, 50, 0], scale: [1, 2, 3] };
    expect(withRotation(integerScale, [10, 45, 5])).toBe(integerScale);
    expect(withScale(integerScale, [2.9, -1.2, 300.4])).toEqual({
      ...integerScale,
      scale: [2, 0, 255],
    });
  });

  it("intersects transform capabilities across every selected record mode", () => {
    const compact: EditorTransform = { mode: 1, cell: [0, 0, 0], rotationIndex: 0 };
    const free: EditorTransform = { mode: 2, location: [50, 50, 0], scale: [1, 1, 1], rotation: [0, 0, 0] };
    const integerScale: EditorTransform = { mode: 3, location: [50, 50, 0], scale: [1, 1, 1] };

    expect(transformCapabilities([compact])).toEqual({ rotateAxes: [false, true, false], scale: false });
    expect(transformCapabilities([free])).toEqual({ rotateAxes: [true, true, true], scale: true });
    expect(transformCapabilities([integerScale])).toEqual({ rotateAxes: [false, false, false], scale: true });
    expect(transformCapabilities([compact, free])).toEqual({ rotateAxes: [false, true, false], scale: false });
    expect(transformCapabilities([free, integerScale])).toEqual({ rotateAxes: [false, false, false], scale: true });
    expect(transformCapabilities([compact, integerScale])).toEqual({ rotateAxes: [false, false, false], scale: false });
  });

  it("turns a group about its pivot, not about each block", () => {
    const pivot: [number, number, number] = [10, 10, 0];
    // One step of +90 yaw sends the offset (dx, dy) to (-dy, dx).
    const turned = rotateTransform({ mode: 1, cell: [12, 10, 0], rotationIndex: 0 }, 1, pivot);
    expect(turned).toEqual({ mode: 1, cell: [10, 12, 0], rotationIndex: 1 });
    // Four steps is the identity, block and position alike.
    const start = { mode: 1 as const, cell: [12, 13, 4] as [number, number, number], rotationIndex: 2 };
    expect(rotateTransform(start, 4, pivot)).toEqual(start);
    // A block turned about itself keeps its cell and only changes facing.
    expect(rotateTransform(start, 1, start.cell)).toEqual({ ...start, rotationIndex: 3 });
  });

  it("mirrors an arbitrarily tilted Item 7 placement across world X without negative scale", () => {
    const source: EditorTransform = {
      mode: 2,
      location: [5050, 9950, 1408.1585],
      scale: [1, 1, 3.2666],
      rotation: [0.0932, 351.2779, 92.1474],
    };
    const mirrored = mirrorSlopeHorizontalTransform(source);
    expect(mirrored.mode).toBe(2);
    if (mirrored.mode !== 2) throw new Error("a mirrored slope must retain its free transform");
    expect(mirrored.location).toEqual(source.location);
    expect(mirrored.scale).toEqual(source.scale);
    close(mirrored.rotation, [0.0932, 188.7221, -92.1474], 9);
    expect(scenePlacement(mirrored).scale).toEqual([1, 3.2666, 1]);
    expect(scenePlacement(mirrored).scale.every((axis) => axis > 0)).toBe(true);
    expect(mirrorSlopeHorizontalTransform(mirrored)).toEqual(source);

    // `% 360` and subtraction can move the last bit of a decoded FRotator.
    // A toggle must still return the exact authored object and clean state.
    const precisionSource: EditorTransform = {
      mode: 2,
      location: [10, 20, 30],
      scale: [1, 2, 3],
      rotation: [26.125, 217.75, -153.7325485286361],
    };
    const precisionMirror = mirrorSlopeHorizontalTransform(precisionSource);
    expect(mirrorSlopeHorizontalTransform(precisionMirror)).toBe(precisionSource);

    const compact: EditorTransform = { mode: 1, cell: [1, 2, 3], rotationIndex: 0 };
    expect(mirrorSlopeHorizontalTransform(compact)).toBe(compact);
  });
});
