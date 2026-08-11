// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Ray, Vector3 } from "three";
import { cellLocation } from "../editor/cells";
import {
  actorLocation,
  actorRotation,
  actorScale,
  offsetTransform,
  scaleTransformAbout,
  spinTransform,
  transformPivot,
  type EditorTransform,
} from "../editor/actors";
import { quaternionFromAxisAngle, snapLocation, multiplyQuaternions, rotateVector } from "../editor/transform";
import { GizmoDrag, axisParameter, snapTo, unwrapAngle, handlesEqual, DEFAULT_SNAP } from "../editor/gizmo";

const GRID_BLOCK: EditorTransform = { mode: 1, cell: [10, 20, 3], rotationIndex: 0 };
const NO_SNAP = { translate: 0, rotate: 0, scale: 0 };
const VIEW = new Vector3(0, 0, -1);

function close(actual: readonly number[], expected: readonly number[], digits = 8): void {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index], digits));
}

/** A ray aimed at a point from far enough away to be unambiguous. */
function rayAt(target: readonly [number, number, number], from: readonly [number, number, number]): Ray {
  const origin = new Vector3(...from);
  return new Ray(origin, new Vector3(...target).sub(origin).normalize());
}

describe("free moves off the grid", () => {
  it("promotes a compact record only when it has to", () => {
    // A whole cell along stays compact: the location is still one a cell decodes to.
    const whole = offsetTransform(GRID_BLOCK, [100, 0, 0]);
    expect(whole.mode).toBe(1);
    expect(whole.mode === 1 && whole.cell).toEqual([11, 20, 3]);
    // Half a cell cannot be said in six bytes, so it becomes a free transform.
    const half = offsetTransform(GRID_BLOCK, [50, 0, 0]);
    expect(half.mode).toBe(2);
    close(actorLocation(half), [cellLocation([10, 20, 3])[0] + 50, 2050, 300]);
  });

  it("drops back to the compact record when a nudge is undone", () => {
    const nudged = offsetTransform(GRID_BLOCK, [5, -3, 0]);
    expect(nudged.mode).toBe(2);
    const back = offsetTransform(nudged, [-5, 3, 0]);
    expect(back.mode).toBe(1);
    expect(back.mode === 1 && back.cell).toEqual([10, 20, 3]);
  });

  it("costs nothing for a delta of zero", () => {
    expect(offsetTransform(GRID_BLOCK, [0, 0, 0])).toBe(GRID_BLOCK);
  });
});

describe("free turns about a pivot", () => {
  /*
   * A quarter turn about the scene's +Y is Unreal yaw *270*, not 90, and that
   * is not a bug to be corrected: the scene basis mirrors X, so it is
   * right-handed where Unreal is left-handed, and a positive turn in one is a
   * negative turn in the other. What `spinTransform` promises is that the
   * resulting scene quaternion is exactly `spin · original` -- the block turns
   * the way the hand dragged it -- and the rotator is whatever says so.
   *
   * This case is also the reason `snapLocation` exists. The turn is exactly
   * expressible in the compact record, but the quaternion round trip that gets
   * there lands the location on 2049.9999999999995, and `isCellAligned` asks
   * for exactness -- so without the snap every gizmo turn would silently cost
   * 29 bytes a block for ever.
   */
  it("keeps a quarter turn in the compact record", () => {
    const pivot = cellLocation([10, 20, 3]);
    const spun = spinTransform(GRID_BLOCK, quaternionFromAxisAngle([0, 1, 0], Math.PI / 2), pivot);
    expect(spun.mode).toBe(1);
    expect(spun.mode === 1 && spun.cell).toEqual([10, 20, 3]);
    expect(spun.mode === 1 && spun.rotationIndex).toBe(3);
  });

  it("orbits a block about a pivot it does not sit on", () => {
    const pivot = cellLocation([10, 20, 3]);
    const neighbour: EditorTransform = { mode: 1, cell: [11, 20, 3], rotationIndex: 0 };
    const spun = spinTransform(neighbour, quaternionFromAxisAngle([0, 1, 0], Math.PI / 2), pivot);
    expect(spun.mode).toBe(1);
    // Cell X runs backwards along the scene's X, so the cell offset (+1, 0) is
    // the scene offset (-1, 0, 0); a right-handed quarter turn about +Y sends
    // that to (0, 0, +1), which is cell (0, -1).
    expect(spun.mode === 1 && spun.cell).toEqual([10, 19, 3]);
  });

  it("composes with a turn the block already carries", () => {
    const start: EditorTransform = { mode: 2, location: [1050, 2050, 300], scale: [1, 1, 1], rotation: [0, 30, 0] };
    const quarter = quaternionFromAxisAngle([0, 1, 0], Math.PI / 2);
    const spun = spinTransform(start, quarter, [1050, 2050, 300]);
    // Rotators cannot be added, so this is the check that the composition went
    // through quaternions at all -- 30 - 90 folded into [0, 360).
    close(actorRotation(spun), [0, 300, 0], 6);
  });

  it("survives being turned back to where it started", () => {
    const eighth = quaternionFromAxisAngle([0, 1, 0], Math.PI / 4);
    const back = quaternionFromAxisAngle([0, 1, 0], -Math.PI / 4);
    const there = spinTransform(GRID_BLOCK, eighth, cellLocation([10, 20, 3]));
    expect(there.mode).toBe(2);
    const home = spinTransform(there, back, cellLocation([10, 20, 3]));
    expect(home.mode).toBe(1);
    expect(home.mode === 1 && home.cell).toEqual([10, 20, 3]);
  });
});

describe("scaling about a pivot", () => {
  it("multiplies the block's own scale and its distance from the pivot", () => {
    const neighbour: EditorTransform = { mode: 1, cell: [11, 20, 3], rotationIndex: 0 };
    const pivot = cellLocation([10, 20, 3]);
    const scaled = scaleTransformAbout(neighbour, [2, 1, 1], pivot);
    expect(actorScale(scaled)).toEqual([2, 1, 1]);
    // 100 cm from the pivot along X becomes 200.
    expect(actorLocation(scaled)[0]).toBeCloseTo(pivot[0] + 200, 8);
  });

  /*
   * The whole point of the request: the format has a float for the scale, so a
   * flattened block is expressible, and nothing on the way to the file may
   * quietly refuse it or round it away.
   */
  it("lets an axis reach exactly zero", () => {
    const flat = scaleTransformAbout(GRID_BLOCK, [1, 0, 1], cellLocation([10, 20, 3]));
    expect(flat.mode).toBe(2);
    expect(actorScale(flat)).toEqual([1, 0, 1]);
  });

  it("stays compact when nothing actually changes", () => {
    const same = scaleTransformAbout(GRID_BLOCK, [1, 1, 1], cellLocation([10, 20, 3]));
    expect(same.mode).toBe(1);
  });
});

describe("the pivot a group turns about", () => {
  it("averages the locations, compact and free alike", () => {
    const pivot = transformPivot([
      { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
      { mode: 2, location: [150, 150, 100], scale: [1, 1, 1], rotation: [0, 0, 0] },
    ]);
    close(pivot ?? [], [100, 100, 50]);
  });

  it("has no answer for an empty selection", () => {
    expect(transformPivot([])).toBeNull();
  });
});

describe("snapping", () => {
  it("rounds to a step, and leaves the value alone without one", () => {
    expect(snapTo(0.37, 0.25)).toBeCloseTo(0.25, 8);
    expect(snapTo(0.63, 0.25)).toBeCloseTo(0.75, 8);
    expect(snapTo(0.37, 0)).toBe(0.37);
  });

  it("cleans up float noise around a whole centimetre but leaves real values", () => {
    close(snapLocation([2049.9999999999995, 150, 300.5]), [2050, 150, 300.5]);
  });

  it("folds an angle difference into half a turn either way", () => {
    expect(unwrapAngle(Math.PI * 1.5)).toBeCloseTo(-Math.PI / 2, 8);
    expect(unwrapAngle(-Math.PI * 1.5)).toBeCloseTo(Math.PI / 2, 8);
  });
});

describe("reading a handle drag off a ray", () => {
  it("measures how far along an axis a ray comes closest", () => {
    const ray = rayAt([3, 0, 0], [3, 5, 0]);
    expect(axisParameter(ray, new Vector3(0, 0, 0), new Vector3(1, 0, 0))).toBeCloseTo(3, 8);
  });

  /*
   * Looking straight down an arrow, every point on it projects to the same
   * place, so "how far along" has no answer. The arithmetic does not say so on
   * its own -- it returns an enormous number -- and a drag that acted on it
   * would fling the selection out of the map.
   */
  it("refuses a ray that runs along the axis it is measuring", () => {
    const ray = new Ray(new Vector3(-10, 0, 0), new Vector3(1, 0, 0));
    expect(axisParameter(ray, new Vector3(0, 0, 0), new Vector3(1, 0, 0))).toBeNull();
  });

  it("tracks a move along one axis and reports nothing on the others", () => {
    const origin = new Vector3(0, 0, 0);
    const drag = new GizmoDrag({ kind: "axis", axis: 0 }, "translate", origin, rayAt([1, 0, 0], [1, 6, 0]), VIEW);
    expect(drag.valid).toBe(true);
    expect(drag.moved).toBe(false);
    drag.track(rayAt([4, 0, 0], [4, 6, 0]), NO_SNAP, false);
    close(drag.translation.toArray(), [3, 0, 0], 6);
  });

  it("snaps a move to the step while snapping is on, and not once it is off", () => {
    const origin = new Vector3(0, 0, 0);
    const press = rayAt([0, 0, 0], [0, 6, 0]);
    const snapped = new GizmoDrag({ kind: "axis", axis: 0 }, "translate", origin, press, VIEW);
    snapped.track(rayAt([0.37, 0, 0], [0.37, 6, 0]), { ...DEFAULT_SNAP, translate: 0.25 }, true);
    expect(snapped.translation.x).toBeCloseTo(0.25, 6);
    const free = new GizmoDrag({ kind: "axis", axis: 0 }, "translate", origin, press, VIEW);
    free.track(rayAt([0.37, 0, 0], [0.37, 6, 0]), { ...DEFAULT_SNAP, translate: 0.25 }, false);
    expect(free.translation.x).toBeCloseTo(0.37, 6);
  });

  /*
   * Scale is the ratio of where the pointer is to where it pressed, which is
   * what makes dragging the handle onto the gizmo's own centre mean zero --
   * the honest gesture for flattening a block, and the reason zero is the floor
   * rather than some small positive epsilon.
   */
  it("reaches zero when a scale handle is dragged back to the centre", () => {
    const origin = new Vector3(0, 0, 0);
    const drag = new GizmoDrag({ kind: "axis", axis: 0 }, "scale", origin, rayAt([1, 0, 0], [1, 6, 0]), VIEW);
    drag.track(rayAt([0.5, 0, 0], [0.5, 6, 0]), NO_SNAP, false);
    close(drag.scale.toArray(), [0.5, 1, 1], 6);
    drag.track(rayAt([0, 0, 0], [0, 6, 0]), NO_SNAP, false);
    close(drag.scale.toArray(), [0, 1, 1], 6);
  });

  it("never scales through the centre into a mirror", () => {
    const origin = new Vector3(0, 0, 0);
    const drag = new GizmoDrag({ kind: "axis", axis: 0 }, "scale", origin, rayAt([1, 0, 0], [1, 6, 0]), VIEW);
    drag.track(rayAt([-2, 0, 0], [-2, 6, 0]), NO_SNAP, false);
    expect(drag.scale.x).toBe(0);
  });

  it("turns a ring drag into an angle about its own axis", () => {
    const origin = new Vector3(0, 0, 0);
    // A ring about scene Y is read on the XZ plane, so the press and the track
    // are a quarter turn apart around it.
    const drag = new GizmoDrag({ kind: "ring", axis: 1 }, "rotate", origin, rayAt([1, 0, 0], [1, 6, 0]), VIEW);
    drag.track(rayAt([0, 0, 1], [0, 6, 1]), NO_SNAP, false);
    expect(Math.abs(drag.rotation.angle)).toBeCloseTo(Math.PI / 2, 6);
    close(drag.rotation.axis.toArray(), [0, 1, 0], 8);
  });
});

describe("telling one handle from another", () => {
  it("tells one axis's handle from another's", () => {
    expect(handlesEqual({ kind: "axis", axis: 0 }, { kind: "axis", axis: 0 })).toBe(true);
    expect(handlesEqual({ kind: "axis", axis: 0 }, { kind: "axis", axis: 1 })).toBe(false);
    expect(handlesEqual({ kind: "axis", axis: 0 }, { kind: "ring", axis: 0 })).toBe(false);
    expect(handlesEqual(null, null)).toBe(true);
    expect(handlesEqual({ kind: "uniform" }, null)).toBe(false);
  });
});

describe("the quaternion helpers the transformer composes with", () => {
  it("multiplies in the order a later turn is applied after an earlier one", () => {
    const quarter = quaternionFromAxisAngle([0, 1, 0], Math.PI / 2);
    const half = multiplyQuaternions(quarter, quarter);
    close(rotateVector(half, [1, 0, 0]), [-1, 0, 0], 8);
  });

  it("turns a vector about an axis", () => {
    close(rotateVector(quaternionFromAxisAngle([0, 1, 0], Math.PI / 2), [1, 0, 0]), [0, 0, -1], 8);
  });
});
