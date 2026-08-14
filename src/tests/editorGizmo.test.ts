// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Ray, Vector3 } from "three";
import { cellLocation } from "../editor/cells";
import {
  actorLocation,
  actorRotation,
  actorScale,
  actorSpec,
  mode3ScaleResult,
  offsetTransform,
  scaleTransformAbout,
  spinTransform,
  transformPivot,
  type EditorTransform,
} from "../editor/actors";
import { quaternionFromAxisAngle, snapLocation, multiplyQuaternions, rotateVector } from "../editor/transform";
import { GizmoDrag, axisParameter, snapTo, unwrapAngle, handlesEqual, DEFAULT_SNAP } from "../editor/gizmo";

const GRID_BLOCK: EditorTransform = { mode: 1, cell: [10, 20, 3], rotationIndex: 0 };
const FREE_BLOCK: EditorTransform = {
  mode: 2,
  location: cellLocation([10, 20, 3]),
  scale: [1, 1, 1],
  rotation: [0, 0, 0],
};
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

describe("moves keep the record's native precision", () => {
  it("snaps a compact record to a cell without promoting it", () => {
    const belowHalf = offsetTransform(GRID_BLOCK, [49, 0, 0]);
    expect(belowHalf).toEqual(GRID_BLOCK);
    const aboveHalf = offsetTransform(GRID_BLOCK, [51, 0, 0]);
    expect(aboveHalf).toEqual({ mode: 1, cell: [11, 20, 3], rotationIndex: 0 });
  });

  it("keeps sub-cell movement in a free record", () => {
    const nudged = offsetTransform(FREE_BLOCK, [5, -3, 0]);
    expect(nudged.mode).toBe(2);
    close(actorLocation(nudged), [1055, 2047, 300]);
    const back = offsetTransform(nudged, [-5, 3, 0]);
    expect(back.mode).toBe(2);
    close(actorLocation(back), cellLocation([10, 20, 3]));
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

  it("does not persist a compact turn that is not a quarter yaw", () => {
    const eighth = quaternionFromAxisAngle([0, 1, 0], Math.PI / 4);
    const turned = spinTransform(GRID_BLOCK, eighth, cellLocation([10, 20, 3]));
    expect(turned).toEqual(GRID_BLOCK);
  });

  it("keeps an arbitrary three-axis turn in a free record", () => {
    const start: EditorTransform = { ...FREE_BLOCK, rotation: [12, 34, 56] };
    const turn = quaternionFromAxisAngle([1, 0, 0], Math.PI / 7);
    const back = quaternionFromAxisAngle([1, 0, 0], -Math.PI / 7);
    const there = spinTransform(start, turn, cellLocation([10, 20, 3]));
    expect(there.mode).toBe(2);
    const home = spinTransform(there, back, cellLocation([10, 20, 3]));
    expect(home.mode).toBe(2);
    close(actorRotation(home), [12, 34, 56], 6);
  });
});

describe("scaling about a pivot", () => {
  it("multiplies the block's own scale and its distance from the pivot", () => {
    const neighbour: EditorTransform = {
      mode: 2,
      location: cellLocation([11, 20, 3]),
      scale: [1, 1, 1],
      rotation: [0, 0, 0],
    };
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
    const flat = scaleTransformAbout(FREE_BLOCK, [1, 0, 1], cellLocation([10, 20, 3]));
    expect(flat.mode).toBe(2);
    expect(actorScale(flat)).toEqual([1, 0, 1]);
  });

  it("keeps compact scale fixed at one", () => {
    const same = scaleTransformAbout(GRID_BLOCK, [2, 0, 8], cellLocation([10, 20, 3]));
    expect(same).toBe(GRID_BLOCK);
    expect(actorScale(same)).toEqual([1, 1, 1]);
  });

  it("truncates and clamps each integer scale after scaling", () => {
    const integerScale: EditorTransform = {
      mode: 3,
      location: cellLocation([10, 20, 3]),
      scale: [2, 3, 254],
    };
    const scaled = scaleTransformAbout(integerScale, [1.9, 0.5, 2], cellLocation([10, 20, 3]));
    expect(scaled).toEqual({ ...integerScale, scale: [3, 1, 255] });
  });

  it("keeps an exact integer target through factor division and multiplication", () => {
    const integerScale: EditorTransform = {
      mode: 3,
      location: cellLocation([10, 20, 3]),
      scale: [7, 11, 3],
    };
    const scaled = scaleTransformAbout(
      integerScale,
      [61 / 7, 30 / 11, 5 / 3],
      cellLocation([10, 20, 3]),
    );
    expect(actorScale(scaled)).toEqual([61, 30, 5]);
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

  it("snaps a mode-3 axis to consecutive final integer scales", () => {
    const origin = new Vector3(0, 0, 0);
    const drag = new GizmoDrag(
      { kind: "axis", axis: 0 },
      "scale",
      origin,
      rayAt([1, 0, 0], [1, 6, 0]),
      VIEW,
    );
    const snap = { ...NO_SNAP, scale: 0.25 };

    drag.track(rayAt([1.34, 0, 0], [1.34, 6, 0]), snap, true);
    close(drag.scale.toArray(), [1.25, 1, 1]);
    const four = scaleTransformAbout(
      { mode: 3, location: [0, 0, 0], scale: [3, 3, 3] },
      drag.scale.toArray(),
      [0, 0, 0],
    );
    expect(actorScale(four)).toEqual([3, 3, 3]);
    expect(actorSpec({ id: 1, itemId: 1, actorId: 1, color: null, params: [], transform: four }).transform)
      .toEqual({ mode: 3, location: [0, 0, 0], scale: [3, 3, 3] });

    drag.track(rayAt([1.68, 0, 0], [1.68, 6, 0]), snap, true);
    close(drag.scale.toArray(), [1.75, 1, 1]);
    const five = scaleTransformAbout(
      { mode: 3, location: [0, 0, 0], scale: [3, 3, 3] },
      drag.scale.toArray(),
      [0, 0, 0],
    );
    expect(actorScale(five)).toEqual([5, 3, 3]);
    expect(actorSpec({ id: 1, itemId: 1, actorId: 1, color: null, params: [], transform: five }).transform)
      .toEqual({ mode: 3, location: [0, 0, 0], scale: [5, 3, 3] });
  });

  it("snaps every mode-3 uniform axis to its own integer result", () => {
    const origin = new Vector3(0, 0, 0);
    const drag = new GizmoDrag(
      { kind: "uniform" },
      "scale",
      origin,
      rayAt([1, 0, 0], [1, 0, 6]),
      VIEW,
    );
    drag.track(rayAt([1.34, 0, 0], [1.34, 0, 6]), { ...NO_SNAP, scale: 0.25 }, true);

    close(drag.scale.toArray(), [1.25, 1.25, 1.25]);
    const scaled = scaleTransformAbout(
      { mode: 3, location: [0, 0, 0], scale: [3, 5, 7] },
      drag.scale.toArray(),
      [0, 0, 0],
    );
    expect(actorScale(scaled)).toEqual([3, 6, 8]);
  });

  it("resolves one raw factor independently for different mode-3 bases", () => {
    expect(mode3ScaleResult([3, 5, 7], [1.34, 1.34, 1.34])).toEqual({
      scale: [4, 6, 9],
      factor: [4 / 3, 6 / 5, 9 / 7],
    });
    expect(mode3ScaleResult([0, 5, 255], [2, 0.1, 2])).toEqual({
      scale: [0, 0, 255],
      factor: [2, 0, 1],
    });
  });

  it("keeps ordinary scale-factor snapping without a mode-3 basis", () => {
    const origin = new Vector3(0, 0, 0);
    const drag = new GizmoDrag(
      { kind: "axis", axis: 0 },
      "scale",
      origin,
      rayAt([1, 0, 0], [1, 6, 0]),
      VIEW,
    );
    drag.track(rayAt([1.34, 0, 0], [1.34, 6, 0]), { ...NO_SNAP, scale: 1 }, true);
    close(drag.scale.toArray(), [1, 1, 1]);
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
