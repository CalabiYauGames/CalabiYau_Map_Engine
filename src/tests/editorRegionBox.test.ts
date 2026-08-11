// @vitest-environment node
import { Ray, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { boxSize, boxVolume, cellBox, type Cell } from "../editor/cells";
import { CELL_DIRECTION } from "../editor/drag";
import {
  FaceDrag,
  axisParameterOf,
  boxCentre,
  defaultFace,
  faceAnchor,
  faceValue,
  facesEqual,
  moveBox,
  resizeFace,
  withFace,
  type RegionFace,
} from "../editor/region";

const GRID = { x: 64, y: 64, z: 32 };

/** A ray from `from` through `to`, the way a camera would produce one. */
function rayThrough(from: [number, number, number], to: [number, number, number]): Ray {
  const origin = new Vector3(...from);
  return new Ray(origin, new Vector3(...to).sub(origin).normalize());
}

describe("moving one face of a box", () => {
  const box = cellBox([4, 4, 0], [9, 7, 0]);

  it("names the cell each face sits at", () => {
    expect(faceValue(box, { axis: 0, side: 0 })).toBe(4);
    expect(faceValue(box, { axis: 0, side: 1 })).toBe(9);
    expect(faceValue(box, { axis: 2, side: 1 })).toBe(0);
  });

  it("pushes a face out without touching the one opposite", () => {
    const { box: taller, face } = withFace(box, { axis: 2, side: 1 }, 7);
    expect(taller).toEqual({ min: [4, 4, 0], max: [9, 7, 7] });
    expect(boxSize(taller)).toEqual([6, 4, 8]);
    // Still the same face: it has not passed anything.
    expect(facesEqual(face, { axis: 2, side: 1 })).toBe(true);
  });

  /**
   * Dragging a face through its opposite is ordinary rather than exceptional --
   * it is how a box is turned round and pulled the other way -- so the pair is
   * re-spanned and the grabbed face comes back named as whichever end it now
   * is. Reporting that flip is what keeps the highlighted handle under the hand
   * that is holding it.
   */
  it("turns the box round when a face passes the other one", () => {
    const { box: flipped, face } = withFace(box, { axis: 0, side: 1 }, 1);
    expect(flipped).toEqual({ min: [1, 4, 0], max: [4, 7, 0] });
    expect(face).toEqual({ axis: 0, side: 0 });
  });

  it("does not call a one-cell box a flip", () => {
    const { face } = withFace(box, { axis: 0, side: 1 }, 4);
    expect(face).toEqual({ axis: 0, side: 1 });
  });

  it("clamps a face to the map rather than letting the box leave it", () => {
    expect(withFace(box, { axis: 2, side: 1 }, 400, GRID).box.max[2]).toBe(GRID.z - 1);
    expect(withFace(box, { axis: 0, side: 0 }, -12, GRID).box.min[0]).toBe(0);
  });

  it("steps a face by whole cells, which is what the wheel and Page Up do", () => {
    const grown = resizeFace(box, { axis: 2, side: 1 }, 3, GRID);
    expect(boxSize(grown.box)).toEqual([6, 4, 4]);
    expect(boxVolume(grown.box)).toBe(96);
    // And back down through the layer it started on, still one step at a time.
    const shrunk = resizeFace(grown.box, { axis: 2, side: 1 }, -4, GRID);
    expect(shrunk.box).toEqual({ min: [4, 4, 0], max: [9, 7, 0] });
  });
});

describe("sliding the whole box", () => {
  it("keeps its size", () => {
    const box = cellBox([4, 4, 0], [9, 7, 2]);
    const moved = moveBox(box, [3, -2, 1], GRID);
    expect(moved).toEqual({ min: [7, 2, 1], max: [12, 5, 3] });
    expect(boxSize(moved)).toEqual(boxSize(box));
  });

  /**
   * Clamped on the movement rather than clipped afterwards: a box shoved at the
   * edge of the map should stop there whole, not be shaved a layer per press
   * until there is nothing left of it.
   */
  it("stops whole at the edge of the map", () => {
    const box = cellBox([2, 2, 28], [5, 5, 30]);
    const moved = moveBox(box, [-9, 0, 9], GRID);
    expect(moved).toEqual({ min: [0, 2, 29], max: [3, 5, 31] });
    expect(boxSize(moved)).toEqual(boxSize(box));
  });
});

describe("where a face's handle stands", () => {
  /**
   * Two of the three cell axes run backwards along the scene's, so "the max
   * face" is at the scene *minimum* on those two. Pinned here because a sign
   * wrong in `faceAnchor` puts the handle on the wrong side of the box, which
   * reads as the drag going the wrong way rather than as a placement bug.
   */
  it("steps out of the centre along the face's own direction", () => {
    const box = cellBox([0, 0, 0], [3, 1, 5]);
    const centre = boxCentre(box);
    for (const axis of [0, 1, 2] as const) {
      const half = boxSize(box)[axis] / 2;
      const direction = CELL_DIRECTION[axis];
      for (const side of [0, 1] as const) {
        const sign = side === 1 ? 1 : -1;
        expect(faceAnchor(box, { axis, side })).toEqual([
          centre[0] + direction[0] * half * sign,
          centre[1] + direction[1] * half * sign,
          centre[2] + direction[2] * half * sign,
        ]);
      }
    }
  });

  it("puts the max face of the height axis on top", () => {
    // Cell height is the scene's Y and runs the same way, so max is up.
    expect(faceAnchor(cellBox([0, 0, 0], [0, 0, 3]), { axis: 2, side: 1 })[1]).toBe(4);
    expect(faceAnchor(cellBox([0, 0, 0], [0, 0, 3]), { axis: 2, side: 0 })[1]).toBe(0);
  });
});

describe("reading a handle drag off the pointer", () => {
  const anchor: [number, number, number] = [-5, 2, -5];

  /**
   * The honest reading: where the pointer's ray comes closest to the axis line
   * through the handle. It tracks the hand in the world rather than at some
   * pixels-per-cell rate, so a face follows the cursor at any distance.
   */
  it("answers how far along the axis the pointer is", () => {
    // Cell height runs along the scene's +Y, so a ray aimed three metres above
    // the anchor is three cells along it.
    const above = rayThrough([20, 5, 20], [-5, 5, -5]);
    expect(axisParameterOf(above, anchor, 2)).toBeCloseTo(3, 6);
    const below = rayThrough([20, 5, 20], [-5, 0.5, -5]);
    expect(axisParameterOf(below, anchor, 2)).toBeCloseTo(-1.5, 6);
  });

  it("reads the two backwards axes the right way round", () => {
    // Cell X runs along the scene's -X, so a point at scene x = -9 is four
    // cells further along cell X than the anchor at -5.
    const along = rayThrough([-7, 40, -5], [-9, 2, -5]);
    expect(axisParameterOf(along, anchor, 0)).toBeCloseTo(4, 6);
    const back = rayThrough([-7, 40, -5], [-1, 2, -5]);
    expect(axisParameterOf(back, anchor, 0)).toBeCloseTo(-4, 6);
  });

  /**
   * The one failure, and it is not a corner case: a picture on a wall is looked
   * at square on, and the axis its box is thickened along is the one running
   * towards the viewer. Two nearly-identical lines come closest everywhere, so
   * there is no answer to give and the caller falls back to a screen
   * convention.
   */
  it("gives up when the axis is pointing at the eye", () => {
    const headOn = rayThrough([-5, 40, -5], [-5, 2, -5]);
    expect(axisParameterOf(headOn, anchor, 2)).toBeNull();
  });
});

describe("a face being dragged", () => {
  const box = cellBox([4, 4, 0], [9, 7, 0]);
  const top: RegionFace = { axis: 2, side: 1 };

  /**
   * Absolute rather than accumulated, for the reason `PlaneDrag.setLift` is:
   * the pointer says where the face *is*, and a position built out of per-frame
   * deltas drifts away from the hand as soon as one is rounded or dropped. The
   * test of that is that a drag which returns to where it started returns the
   * box with it.
   */
  it("takes the pointer's position, not its movement", () => {
    const drag = new FaceDrag(box, top, 10);
    expect(drag.at(16).box).toEqual({ min: [4, 4, 0], max: [9, 7, 6] });
    expect(drag.at(13).box).toEqual({ min: [4, 4, 0], max: [9, 7, 3] });
    expect(drag.at(10).box).toEqual(box);
    // Rounded, so half a cell of hand tremor is not half a layer of box.
    expect(drag.at(13.4).box.max[2]).toBe(3);
    expect(drag.at(13.6).box.max[2]).toBe(4);
  });

  it("keeps the box it started from, whatever the drag does to it", () => {
    const drag = new FaceDrag(box, top, 0);
    drag.at(9);
    expect(drag.box).toEqual(box);
    expect(drag.face).toEqual(top);
    expect(drag.anchor).toEqual(faceAnchor(box, top));
  });

  it("reports the flip when the pointer pulls a face past the other one", () => {
    const drag = new FaceDrag(box, top, 0);
    const pulled = drag.at(-4, GRID);
    expect(pulled.box).toEqual({ min: [4, 4, 0], max: [9, 7, 0] });
    // Clamped at the floor of the map, so it cannot actually get past it here.
    const wide = new FaceDrag(cellBox([4, 4, 5], [9, 7, 5]), top, 0);
    const under = wide.at(-8, GRID);
    expect(under.box).toEqual({ min: [4, 4, 0], max: [9, 7, 5] });
    expect(under.face).toEqual({ axis: 2, side: 0 });
  });

  it("clamps to the map on the way out as well", () => {
    const drag = new FaceDrag(box, top, 0);
    expect(drag.at(500, GRID).box.max[2]).toBe(GRID.z - 1);
  });
});

/**
 * A box a drag leaves behind is one layer thick, and the next thing anybody
 * does to it is give it depth. Of the layer axis's two faces the one worth
 * handing over is the near one: pulling the far face grows the box away from
 * the viewer, through whatever it was drawn against.
 */
describe("which face a new box offers first", () => {
  it("takes the side the camera is on", () => {
    const box = cellBox([4, 4, 0], [9, 7, 0]);
    const centre = boxCentre(box);
    // Cell height runs along the scene's +Y, so a camera above wants the top.
    expect(defaultFace(box, 2, { x: centre[0], y: centre[1] + 30, z: centre[2] })).toEqual({ axis: 2, side: 1 });
    expect(defaultFace(box, 2, { x: centre[0], y: centre[1] - 30, z: centre[2] })).toEqual({ axis: 2, side: 0 });
    // Cell X runs backwards along the scene's, so a camera at greater x is on
    // the *min* side of it.
    expect(defaultFace(box, 0, { x: centre[0] + 30, y: centre[1], z: centre[2] })).toEqual({ axis: 0, side: 0 });
    expect(defaultFace(box, 0, { x: centre[0] - 30, y: centre[1], z: centre[2] })).toEqual({ axis: 0, side: 1 });
  });
});

describe("keeping the panel's numbers and the box in step", () => {
  /**
   * The size field grows the box from its start, and the start field slides it
   * whole: one field cannot honestly mean both, and these are the two halves
   * `RegionSection` wires up.
   */
  it("sizes from the start and slides from the start", () => {
    let box = cellBox([2, 3, 4], [2, 3, 4]);
    const sized: Cell = [16, 16, 8];
    for (const axis of [0, 1, 2] as const) {
      box = withFace(box, { axis, side: 1 }, box.min[axis] + sized[axis] - 1, GRID).box;
    }
    expect(boxSize(box)).toEqual([16, 16, 8]);
    expect(boxVolume(box)).toBe(2048);
    const slid = moveBox(box, [0 - box.min[0], 0, 0], GRID);
    expect(slid.min[0]).toBe(0);
    expect(boxSize(slid)).toEqual([16, 16, 8]);
  });
});
