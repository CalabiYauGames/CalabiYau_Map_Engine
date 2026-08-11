/**
 * The region box as an object in the scene, rather than as arithmetic.
 *
 * `editorRegionBox.test.ts` pins where a face *is*; this pins that the thing
 * drawn there can be found and taken hold of. Those are different questions,
 * and the second one is where a gizmo goes wrong: a handle standing at the
 * right place but not pickable, or pickable while it is hidden, is a bug no
 * amount of correct geometry prevents. No WebGL is involved -- three's
 * raycaster is plain arithmetic over the scene graph -- so jsdom is enough.
 */

import { PerspectiveCamera, Raycaster, Scene, Vector2 } from "three";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { cellBox } from "../editor/cells";
import { faceAnchor, type RegionFace } from "../editor/region";
import { RegionGizmo } from "../scene/edit/RegionGizmo";

const TOP: RegionFace = { axis: 2, side: 1 };

beforeAll(() => {
  // jsdom has no 2D context and complains at length the first time anything
  // asks for one. The axis labels are decoration and already cope with not
  // getting one, so stubbing it both quietens the run and pins that coping.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

/** A camera looking straight down at a point, from far enough to see it. */
function overhead(at: readonly [number, number, number]): PerspectiveCamera {
  const camera = new PerspectiveCamera(58, 1.6, 0.01, 2500);
  camera.position.set(at[0], at[1] + 20, at[2]);
  camera.lookAt(at[0], at[1], at[2]);
  camera.updateMatrixWorld(true);
  return camera;
}

describe("the region box gizmo", () => {
  it("stands a handle on the middle of every face", () => {
    const gizmo = new RegionGizmo(new Scene());
    const box = cellBox([2, 3, 0], [5, 6, 2]);
    gizmo.set(box, TOP, null);
    const targets = gizmo.handleTargets;
    expect(targets).toHaveLength(6);
    const seen = new Set<string>();
    for (const target of targets) {
      const face = gizmo.faceOf(target);
      expect(face).not.toBeNull();
      seen.add(`${face?.axis}${face?.side}`);
      expect(target.position.toArray()).toEqual(faceAnchor(box, face as RegionFace));
    }
    expect(seen.size).toBe(6);
    gizmo.dispose();
  });

  /**
   * The gesture this whole redesign turns on: the pointer is over a handle, and
   * pressing takes hold of that face. If the ray cannot find it, there is no
   * way to give a box its third dimension at all.
   */
  it("can be found by a ray, and answers which face was grabbed", () => {
    const gizmo = new RegionGizmo(new Scene());
    const box = cellBox([0, 0, 0], [0, 0, 0]);
    gizmo.set(box, TOP, null);
    const anchor = faceAnchor(box, TOP);
    const camera = overhead(anchor);
    gizmo.faceCamera(camera, 800);

    const raycaster = new Raycaster();
    raycaster.setFromCamera(new Vector2(0, 0), camera);
    const hit = raycaster.intersectObjects(gizmo.handleTargets, false)[0];
    expect(hit).toBeDefined();
    // Sorted by distance, so the near handle wins over the one behind the box.
    expect(gizmo.faceOf(hit.object)).toEqual(TOP);
    gizmo.dispose();
  });

  /**
   * `Raycaster` does not consult `visible`, so anything still in the pick list
   * is grabbable whether or not it is drawn. Both of these hide the handles --
   * a box being dragged out has nothing to grab, and no box has no handles --
   * and both have to empty the list rather than merely stop drawing it.
   */
  it("offers nothing to pick while its handles are put away", () => {
    const gizmo = new RegionGizmo(new Scene());
    const box = cellBox([0, 0, 0], [3, 3, 1]);
    gizmo.set(box, TOP, null, false);
    expect(gizmo.handleTargets).toHaveLength(0);
    // The volume is still there: it is what the wheel is gated on, not a grab.
    expect(gizmo.volumeTarget).not.toBeNull();
    gizmo.set(null, null, null);
    expect(gizmo.handleTargets).toHaveLength(0);
    expect(gizmo.volumeTarget).toBeNull();
    gizmo.dispose();
  });

  /**
   * A handle that shrinks with distance is a handle you cannot grab from across
   * a map, so it is sized in pixels of viewport rather than in metres.
   */
  it("keeps a handle the same size on screen however far away it is", () => {
    const gizmo = new RegionGizmo(new Scene());
    const box = cellBox([0, 0, 0], [0, 0, 0]);
    gizmo.set(box, TOP, null);
    const anchor = faceAnchor(box, TOP);

    const near = overhead(anchor);
    gizmo.faceCamera(near, 800);
    const close = gizmo.handleTargets[0].scale.x;

    const far = overhead(anchor);
    far.position.setY(anchor[1] + 200);
    far.updateMatrixWorld(true);
    gizmo.faceCamera(far, 800);
    const distant = gizmo.handleTargets[0].scale.x;

    // Ten times as far away is ten times as large in the world, which is the
    // same number of pixels.
    expect(distant / close).toBeGreaterThan(5);
    expect(distant / close).toBeLessThan(20);
    gizmo.dispose();
  });

  it("survives being pushed about and thrown away", () => {
    const scene = new Scene();
    const gizmo = new RegionGizmo(scene);
    for (const height of [0, 4, 9, 2]) {
      gizmo.set(cellBox([1, 1, 0], [4, 4, height]), { axis: 2, side: 1 }, { axis: 0, side: 0 });
      gizmo.faceCamera(overhead([0, 0, 0]), 800);
    }
    gizmo.set(null, null, null);
    gizmo.dispose();
    expect(scene.children).toHaveLength(0);
  });
});
