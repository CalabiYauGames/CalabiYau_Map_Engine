// @vitest-environment node
import { describe, expect, it } from "vitest";
import { actorPositionToThree, actorRotationToThree, actorScaleToThree } from "../data/ugc/coords";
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
import { actorFromRecord, normalizeTransform, promoteTransform, rotateTransform, scenePlacement } from "../editor/actors";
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

describe("the editor's transform agrees with the compiler's", () => {
  /*
   * Two copies of the same basis change exist on purpose -- the pack's is
   * pinned to the Python exporter's expression order, this one carries an
   * inverse the pack has no use for -- so this is the test that stops them
   * drifting apart. It is the only place both are imported.
   */
  it("produces the same quaternion for every rotation", () => {
    for (const rotation of ROTATIONS) {
      close(ueRotationToQuaternion(rotation), actorRotationToThree(rotation), 12);
    }
  });

  it("produces the same position and scale", () => {
    for (const location of [[0, 0, 0], [50, 50, 0], [12750, -600, 250], [1, 2, 3]] as [number, number, number][]) {
      close(ueLocationToScene(location), actorPositionToThree(location), 12);
    }
    for (const scale of [[1, 1, 1], [1, 2, 3], [0.5, 1, 1.4142]] as [number, number, number][]) {
      expect(swapScaleAxes(scale)).toEqual(actorScaleToThree(scale));
    }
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
      expect(cellOrigin(cell)).toEqual(actorPositionToThree(cellLocation(cell)));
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
    expect(actor.color).toEqual([200, 100, 50]);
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

  it("puts an authored actor back exactly where it was read from", () => {
    const cell: [number, number, number] = [7, 8, 9];
    const placement = scenePlacement({ mode: 1, cell, rotationIndex: 2 });
    expect(placement.position).toEqual(actorPositionToThree(cellLocation(cell)));
    close(placement.quaternion, actorRotationToThree([0, 180, 0]), 12);
  });

  it("collapses a free transform back to the compact one where it fits", () => {
    const free = promoteTransform({ mode: 1, cell: [3, 4, 5], rotationIndex: 1 });
    expect(free.mode).toBe(2);
    expect(normalizeTransform(free)).toEqual({ mode: 1, cell: [3, 4, 5], rotationIndex: 1 });
    // Anything the compact record cannot say stays free.
    expect(normalizeTransform({ ...free, scale: [1, 1, 2] }).mode).toBe(2);
    expect(normalizeTransform({ ...free, rotation: [0, 45, 0] }).mode).toBe(2);
    expect(normalizeTransform({ ...free, location: [12.5, 50, 0] }).mode).toBe(2);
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
});
