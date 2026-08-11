// @vitest-environment node
import { Ray, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { cellAt, cellCentre, type Cell } from "../editor/cells";
import { CELL_DIRECTION, LayerPlane, PlaneDrag, Stroke } from "../editor/drag";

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

/**
 * A box dragged out around a picture standing in the air.
 *
 * The wall these use runs along cell Y = 4 -- scene z in [-5, -4] -- and is
 * looked at from (0, 10, 20), which is roughly where a camera framing it would
 * be. Its face towards the camera has the scene normal (0, 0, 1), and a normal
 * along scene Z pins the cell's Y, so "the picture's layer" is cell Y = 4.
 */
describe("a box dragged out on one layer", () => {
  /** The press ray of a click aimed above the picture, at no geometry at all. */
  const skyPress = () => rayThrough([0, 10, 20], [-9.5, 12.3, -4.5]);
  /** A pointer past the bottom right of the picture, where only the ground is. */
  const pastTheEdge = () => rayThrough([0, 10, 20], [-30, 0, -30]);
  const wallFace = { x: 0, y: 0, z: 1 };

  /**
   * The bug the whole class exists for.
   *
   * The pointer has left the picture's silhouette and is over open ground, a
   * long way behind it. Reading the corner off what the ray hits puts it on the
   * ground; reading it off the layer keeps it beside the picture, which is the
   * only place a box around an irregular shape can have its corners.
   */
  it("keeps the far corner on the layer, not on what the ray would hit", () => {
    const drag = new PlaneDrag(rayThrough([0, 10, 20], [-9.5, 5.5, -4.5]), {
      cell: [9, 4, 5],
      normal: wallFace,
      settled: true,
    });
    expect(drag.axis).toBe(1);
    expect(drag.pending).toBe(false);
    expect(drag.box).toEqual({ min: [9, 4, 5], max: [9, 4, 5] });
    expect(drag.track(pastTheEdge())).toBe(true);
    expect(drag.corner).toEqual([14, 4, 5]);
    expect(drag.box).toEqual({ min: [9, 4, 5], max: [14, 4, 5] });
  });

  it("has nothing to describe until it has a layer", () => {
    const drag = new PlaneDrag(skyPress(), null);
    expect(drag.axis).toBeNull();
    expect(drag.anchor).toBeNull();
    expect(drag.box).toBeNull();
    expect(drag.track(pastTheEdge())).toBe(false);
    expect(drag.box).toBeNull();
  });

  /**
   * Both corners in the air, which is what boxing an irregular shape in needs:
   * the corners of its bounding box are empty by definition, or the shape would
   * not be irregular. The press is re-read on the layer the drag finds, so the
   * corner ends up above the picture rather than under it.
   */
  it("takes its layer from the first surface a press in mid-air crosses", () => {
    const drag = new PlaneDrag(skyPress(), null);
    expect(drag.adopt([9, 4, 5], wallFace)).toBe(true);
    expect(drag.pending).toBe(false);
    expect(drag.anchor).toEqual([9, 4, 12]);
    expect(drag.track(pastTheEdge())).toBe(true);
    expect(drag.box).toEqual({ min: [9, 4, 5], max: [14, 4, 12] });
    // Settled: a second surface further along the drag does not move it again.
    expect(drag.adopt([2, 9, 0], { x: 0, y: 1, z: 0 })).toBe(false);
    expect(drag.anchor).toEqual([9, 4, 12]);
  });

  it("leaves a press that landed on a surface alone", () => {
    const drag = new PlaneDrag(skyPress(), { cell: [2, 9, 0], normal: { x: 0, y: 1, z: 0 }, settled: true });
    expect(drag.adopt([9, 4, 5], wallFace)).toBe(false);
    expect(drag.axis).toBe(2);
    expect(drag.anchor).toEqual([2, 9, 0]);
  });

  /**
   * A press over open ground has the build plane and nothing else, which is a
   * guess at a height rather than at a direction. Another floor is the same
   * guess, so crossing one must not haul the box up to it; a wall is a
   * different answer entirely, and takes over.
   */
  it("gives up a build-plane guess only for a layer that runs another way", () => {
    const press = rayThrough([0, 10, 20], [-20, 0, -20]);
    const drag = new PlaneDrag(press, { cell: [20, 20, 0], normal: { x: 0, y: 1, z: 0 }, settled: false });
    expect(drag.pending).toBe(true);
    expect(drag.adopt([3, 3, 5], { x: 0, y: 1, z: 0 })).toBe(false);
    expect(drag.anchor).toEqual([20, 20, 0]);
    expect(drag.adopt([9, 4, 5], wallFace)).toBe(true);
    expect(drag.axis).toBe(1);
    expect(drag.anchor).toEqual([12, 4, 3]);
  });

  /**
   * The lift is the axis the pointer cannot reach, which is the one the layer
   * pins: height for a box on the ground, thickness for one drawn on a wall.
   * Always adding it to the height would do nothing at all on a wall, since the
   * pointer already covers height there.
   */
  it("lifts the far corner along the layer's own axis", () => {
    const wall = new PlaneDrag(skyPress(), { cell: [9, 4, 5], normal: wallFace, settled: true });
    expect(wall.raise(2, 128)).toBe(true);
    expect(wall.corner).toEqual([9, 6, 5]);
    expect(wall.box).toEqual({ min: [9, 4, 5], max: [9, 6, 5] });

    const floor = new PlaneDrag(skyPress(), { cell: [9, 4, 5], normal: { x: 0, y: 1, z: 0 }, settled: true });
    expect(floor.raise(-3, 128)).toBe(true);
    expect(floor.corner).toEqual([9, 4, 2]);
  });

  it("will not lift the corner further than the map is deep", () => {
    const drag = new PlaneDrag(skyPress(), { cell: [9, 4, 5], normal: wallFace, settled: true });
    expect(drag.raise(1000, 8)).toBe(true);
    expect(drag.lift).toBe(8);
    expect(drag.raise(1, 8)).toBe(false);
  });

  it("leaves the corner where it was for a ray that has run away from the layer", () => {
    const drag = new PlaneDrag(skyPress(), { cell: [9, 4, 5], normal: wallFace, settled: true });
    expect(drag.track(pastTheEdge())).toBe(true);
    // Aimed away from the wall from in front of it: it never crosses the layer.
    expect(drag.track(rayThrough([0, 10, 20], [10, 12, 40]))).toBe(false);
    expect(drag.corner).toEqual([14, 4, 5]);
  });
});

/**
 * Not turning the box through ninety degrees halfway through drawing it.
 *
 * Taking the layer from a crossed surface answers "which plane did you mean?",
 * and that is a question about the start of a gesture. Left ungated it fires
 * whenever a drag started on open ground sweeps across the side of anything --
 * the box flips upright and jumps somewhere else, mid-drag, and never
 * recovers. These are the three limits that close it.
 */
describe("what may still take a drag's layer over", () => {
  const GRID = { x: 64, y: 64, z: 32 };
  const wallFace = { x: 0, y: 0, z: 1 };
  const press = () => rayThrough([0, 10, 20], [-20, 0, -20]);
  const ground = () => ({ cell: [20, 20, 0] as Cell, normal: { x: 0, y: 1, z: 0 }, settled: false });
  const at = { x: 400, y: 300 };

  it("still re-plans while the hand has barely left the press", () => {
    const drag = new PlaneDrag(press(), ground(), at, GRID);
    expect(drag.adopt([9, 4, 5], wallFace, { x: at.x + 12, y: at.y + 9 })).toBe(true);
    expect(drag.axis).toBe(1);
  });

  /**
   * The bug this exists for: the rectangle is already drawn, and sweeping past
   * a wall on the way to its far corner must not turn the whole thing upright.
   */
  it("refuses once a rectangle has been dragged out", () => {
    const drag = new PlaneDrag(press(), ground(), at, GRID);
    expect(drag.adopt([9, 4, 5], wallFace, { x: at.x + 180, y: at.y + 40 })).toBe(false);
    expect(drag.axis).toBe(2);
    expect(drag.anchor).toEqual([20, 20, 0]);
    // And it stays refused: the hand coming back does not re-open the question.
    expect(drag.adopt([9, 4, 5], wallFace, { x: at.x, y: at.y })).toBe(true);
  });

  /**
   * A drag with no layer at all is the exception, and has to be: until it finds
   * one it describes no cells, so there is nothing for a late answer to spoil.
   */
  it("lets a drag that has no layer take one at any distance", () => {
    const drag = new PlaneDrag(rayThrough([0, 10, 20], [-9.5, 12.3, -4.5]), null, at, GRID);
    expect(drag.planeless).toBe(true);
    expect(drag.adopt([9, 4, 5], wallFace, { x: at.x + 600, y: at.y + 400 })).toBe(true);
    expect(drag.planeless).toBe(false);
  });

  /**
   * A press ray that meets the new layer at a grazing angle answers with a cell
   * a thousand steps away -- honest arithmetic, nobody's intent -- and the box
   * spanning it covers the whole map once clipped.
   */
  it("refuses an anchor flung off the edge of the world", () => {
    const grazing = () => rayThrough([0, 10, 0], [1000, 10, -4.6]);
    const bounded = new PlaneDrag(grazing(), ground(), at, GRID);
    expect(bounded.adopt([9, 4, 5], wallFace, at)).toBe(false);
    expect(bounded.axis).toBe(2);
    // The grid is what refused it: with no map to measure against, the same
    // geometry is accepted exactly as it always was.
    const unbounded = new PlaneDrag(grazing(), ground(), at, null);
    expect(unbounded.adopt([9, 4, 5], wallFace, at)).toBe(true);
  });

  /** A caller with nothing to say about the pointer gets the ungated behaviour. */
  it("does not gate a caller that gives no pointer", () => {
    const drag = new PlaneDrag(press(), ground(), at, GRID);
    expect(drag.adopt([9, 4, 5], wallFace)).toBe(true);
  });
});

/**
 * The third dimension, which the middle button hands the pointer in the
 * viewport: the rectangle drawn on the layer stays where it is, and what moves
 * is how far off that layer the far corner stands.
 */describe("a box pulled off its layer into a solid", () => {
  const press = () => rayThrough([0, 10, 20], [-9.5, 5.5, -4.5]);
  const wallFace = { x: 0, y: 0, z: 1 };
  const seed = () => ({ cell: [9, 4, 5] as Cell, normal: wallFace, settled: true });

  it("is one layer thick until the lift gives it depth", () => {
    const drag = new PlaneDrag(press(), seed());
    expect(drag.track(rayThrough([0, 10, 20], [-30, 0, -30]))).toBe(true);
    expect(drag.box).toEqual({ min: [9, 4, 5], max: [14, 4, 5] });
    expect(drag.setLift(6, 128)).toBe(true);
    expect(drag.box).toEqual({ min: [9, 4, 5], max: [14, 10, 5] });
    // And back through the layer the other way, which is just as ordinary.
    expect(drag.setLift(-4, 128)).toBe(true);
    expect(drag.box).toEqual({ min: [9, 0, 5], max: [14, 4, 5] });
  });

  /**
   * Absolute rather than a nudge, because the pointer says where it *is*: a
   * lift built up out of per-frame deltas drifts away from the hand holding it
   * as soon as one of them is rounded or dropped.
   */
  it("takes the lift as a position, rounds it, and clamps it", () => {
    const drag = new PlaneDrag(press(), seed());
    expect(drag.setLift(3.4, 128)).toBe(true);
    expect(drag.lift).toBe(3);
    expect(drag.setLift(3.4, 128)).toBe(false);
    expect(drag.setLift(400, 128)).toBe(true);
    expect(drag.lift).toBe(128);
    // Page Up and Page Down still work in terms of the same number.
    expect(drag.raise(-1, 128)).toBe(true);
    expect(drag.lift).toBe(127);
  });

  /**
   * Which way each cell index grows, pinned against `cellAt`.
   *
   * Cell X and Y run *backwards* along the scene's X and Z, and a lift dragged
   * by the pointer is geared off this: getting it wrong is a drag that goes the
   * wrong way, which reads as a broken mouse rather than as a sign error.
   */
  it("knows which way in the scene each cell index grows", () => {
    for (const axis of [0, 1, 2] as const) {
      const cell: Cell = [3, 4, 5];
      const centre = cellCentre(cell);
      const step = CELL_DIRECTION[axis];
      const next = cellAt({ x: centre[0] + step[0], y: centre[1] + step[1], z: centre[2] + step[2] });
      const expected: Cell = [...cell];
      expected[axis] += 1;
      expect(next).toEqual(expected);
    }
  });
});
