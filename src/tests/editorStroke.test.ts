// @vitest-environment node
import { Ray, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { cellCentre, type Cell } from "../editor/cells";
import { LayerPlane, Stroke } from "../editor/drag";

/** A ray from `from` through `to`, the way a camera would produce one. */
function rayThrough(from: [number, number, number], to: [number, number, number]): Ray {
  const origin = new Vector3(...from);
  return new Ray(origin, new Vector3(...to).sub(origin).normalize());
}

/** A ray pointing straight down through the middle of a cell. */
function downAt(cell: Cell): Ray {
  const centre = cellCentre(cell);
  return rayThrough([centre[0], 40, centre[2]], centre);
}

describe("locking a stroke to one layer", () => {
  it("pins the height when the stroke starts on a horizontal face", () => {
    const stroke = new Stroke([4, 4, 0], { x: 0, y: 1, z: 0 }, 100, 100);
    expect(stroke.axis).toBe(2);
    expect(stroke.value).toBe(0);
    expect(stroke.cellFor(downAt([7, 9, 0]))).toEqual([7, 9, 0]);
    expect(stroke.holds([1, 2, 0])).toBe(true);
    expect(stroke.holds([1, 2, 3])).toBe(false);
  });

  it("pins the row when the stroke starts on a wall", () => {
    // A face whose normal runs along the scene's X pins the cell's own X.
    const stroke = new Stroke([6, 2, 3], { x: -1, y: 0, z: 0 }, 0, 0);
    expect(stroke.axis).toBe(0);
    expect(stroke.value).toBe(6);
    expect(stroke.holds([6, 40, 40])).toBe(true);
    expect(stroke.holds([7, 2, 3])).toBe(false);
  });

  /**
   * The bug this whole class exists for.
   *
   * A ray aimed at a block five layers up still answers with a cell on the
   * locked layer, so a block the stroke has just placed -- which is exactly
   * what the ray starts hitting a frame later -- cannot decide where the next
   * one goes.
   */
  it("answers from the layer, not from whatever the ray would hit", () => {
    const stroke = new Stroke([4, 4, 0], { x: 0, y: 1, z: 0 }, 100, 100);
    const target = cellCentre([7, 9, 5]);
    expect(stroke.cellFor(rayThrough([0, 30, 0], target))?.[2]).toBe(0);
  });

  it("refuses a ray that runs away from its layer", () => {
    const stroke = new Stroke([4, 4, 0], { x: 0, y: 1, z: 0 }, 0, 0);
    expect(stroke.cellFor(new Ray(new Vector3(-4.5, 10, -4.5), new Vector3(0, 1, 0)))).toBeNull();
  });
});

/**
 * The same plane, used for the other half of its job.
 *
 * A dragged box asks it what a pointer aimed at nothing means. Without an
 * answer the far corner freezes the moment the ray clears the horizon, which is
 * exactly when you look up to see how tall to make the box.
 */
describe("a layer as the answer for a pointer over nothing", () => {
  it("keeps answering for a ray that has left the ground behind", () => {
    const layer = new LayerPlane([4, 4, 0], { x: 0, y: 1, z: 0 });
    // Aimed above the horizon from inside the map: it meets no geometry and no
    // build plane, but it does cross the layer, behind the camera or in front.
    const skyward = rayThrough([-4.5, 2, -4.5], [-40.5, 8, -40.5]);
    expect(layer.cellFor(skyward)).toBeNull();
    // Aimed down and away, far past anything built: still a cell on the layer.
    const distant = rayThrough([-4.5, 20, -4.5], [-60.5, 0.5, -60.5]);
    expect(layer.cellFor(distant)).toEqual([60, 60, 0]);
  });

  it("carries the anchor's own orientation, so a wall stays a wall", () => {
    const layer = new LayerPlane([6, 2, 3], { x: -1, y: 0, z: 0 });
    expect(layer.axis).toBe(0);
    expect(layer.value).toBe(6);
    expect(layer.cellFor(rayThrough([0, 4, -3.5], [-6.5, 9.5, -3.5]))).toEqual([6, 3, 9]);
  });
});

describe("what a stroke is allowed to repeat", () => {  it("refuses to act twice without the pointer moving", () => {
    const stroke = new Stroke([0, 0, 0], { x: 0, y: 1, z: 0 }, 100, 100);
    // The very thing a held click used to do: the scene changed under a still
    // cursor, so every frame offered a different cell.
    expect(stroke.claim(100, 100, { kind: "cell", cell: [1, 0, 0] })).toBe(false);
    expect(stroke.claim(100, 100, { kind: "cell", cell: [2, 0, 0] })).toBe(false);
    expect(stroke.claim(100, 100, { kind: "actor", id: 7 })).toBe(false);
    expect(stroke.claim(101, 100, { kind: "cell", cell: [1, 0, 0] })).toBe(true);
  });

  it("takes each target once, however often the pointer crosses it", () => {
    const stroke = new Stroke([0, 0, 0], { x: 0, y: 1, z: 0 }, 0, 0);
    expect(stroke.claim(1, 0, { kind: "cell", cell: [1, 0, 0] })).toBe(true);
    expect(stroke.claim(2, 0, { kind: "cell", cell: [2, 0, 0] })).toBe(true);
    expect(stroke.claim(3, 0, { kind: "cell", cell: [1, 0, 0] })).toBe(false);
    expect(stroke.claim(4, 0, { kind: "actor", id: 5 })).toBe(true);
    expect(stroke.claim(5, 0, { kind: "actor", id: 5 })).toBe(false);
  });

  it("counts what the press itself did", () => {
    const stroke = new Stroke([3, 3, 0], { x: 0, y: 1, z: 0 }, 0, 0);
    stroke.took({ kind: "cell", cell: [3, 3, 0] });
    expect(stroke.claim(9, 9, { kind: "cell", cell: [3, 3, 0] })).toBe(false);
    expect(stroke.claim(9, 9, { kind: "cell", cell: [3, 4, 0] })).toBe(true);
  });

  /**
   * A refused claim leaves the pointer mark where it was, so the test is always
   * "has the pointer moved since the last thing that actually happened".
   */
  it("measures movement from the last edit, not from the last frame", () => {
    const stroke = new Stroke([0, 0, 0], { x: 0, y: 1, z: 0 }, 0, 0);
    expect(stroke.claim(10, 0, { kind: "cell", cell: [1, 0, 0] })).toBe(true);
    expect(stroke.claim(11, 0, { kind: "cell", cell: [1, 0, 0] })).toBe(false);
    expect(stroke.claim(11, 0, { kind: "cell", cell: [2, 0, 0] })).toBe(true);
  });
});
