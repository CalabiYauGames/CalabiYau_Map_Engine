/**
 * The transformer as an object in the scene, rather than as arithmetic.
 *
 * `editorGizmo.test.ts` pins what a drag *means*; this pins that the thing
 * being dragged can be found at all. Those are different questions, and the
 * second one is where a gizmo goes wrong -- a handle drawn at the right place
 * but not pickable, or pickable while it is hidden, is a bug no amount of
 * correct geometry prevents.
 *
 * The hidden case is the one worth the file. All three modes' handles are built
 * once and switched by visibility, and `Raycaster` does not consult `visible`:
 * a ring left in the pick list is grabbed from underneath the arrows standing
 * in its place, and the drag that follows turns the selection when the user
 * asked to move it. Same trap `RegionGizmo.handleTargets` documents.
 *
 * No WebGL is involved -- three's raycaster is plain arithmetic over the scene
 * graph -- so jsdom is enough.
 */

import { PerspectiveCamera, Raycaster, Scene, Vector2 } from "three";
import { describe, expect, it } from "vitest";
import { transformCapabilities, type EditorTransform, type TransformCapabilities } from "../editor/actors";
import type { TransformMode } from "../editor/gizmo";
import { TransformGizmo } from "../scene/edit/TransformGizmo";

/** A camera looking at the origin from a corner, so all three axes are in view. */
function corner(): PerspectiveCamera {
  const camera = new PerspectiveCamera(58, 1.6, 0.01, 2500);
  camera.position.set(9, 7, 11);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  return camera;
}

function standing(mode: TransformMode, capabilities?: TransformCapabilities): { gizmo: TransformGizmo; camera: PerspectiveCamera } {
  const gizmo = new TransformGizmo(new Scene());
  gizmo.setVisible(true);
  gizmo.set([0, 0, 0], mode, capabilities);
  const camera = corner();
  // The same call the render loop makes: the handles are scaled against the
  // camera and their matrices settled, because they are picked before the frame
  // they belong to is drawn.
  gizmo.faceCamera(camera, 800);
  return { gizmo, camera };
}

/** What kinds of handle a mode puts in front of the pointer. */
function kinds(gizmo: TransformGizmo): string[] {
  const seen = new Set<string>();
  for (const target of gizmo.handleTargets) {
    const handle = gizmo.handleOf(target);
    if (handle) seen.add(handle.kind === "uniform" ? "uniform" : `${handle.kind}${handle.axis}`);
  }
  return [...seen].sort();
}

describe("the transformer's handles", () => {
  it("offers arrows and planes to move, rings to turn, and a centre to scale", () => {
    expect(kinds(standing("translate").gizmo)).toEqual(
      ["axis0", "axis1", "axis2", "plane0", "plane1", "plane2"],
    );
    expect(kinds(standing("rotate").gizmo)).toEqual(["ring0", "ring1", "ring2"]);
    expect(kinds(standing("scale").gizmo)).toEqual(["axis0", "axis1", "axis2", "uniform"]);
  });

  it("never leaves another mode's handles pickable", () => {
    const { gizmo } = standing("translate");
    expect(kinds(gizmo).some((kind) => kind.startsWith("ring"))).toBe(false);
    gizmo.set([0, 0, 0], "rotate");
    gizmo.faceCamera(corner(), 800);
    expect(kinds(gizmo).some((kind) => kind.startsWith("axis"))).toBe(false);
    expect(kinds(gizmo).some((kind) => kind.startsWith("plane"))).toBe(false);
  });

  it("offers only handles supported by every selected record mode", () => {
    const compact: EditorTransform = { mode: 1, cell: [0, 0, 0], rotationIndex: 0 };
    const free: EditorTransform = { mode: 2, location: [50, 50, 0], scale: [1, 1, 1], rotation: [0, 0, 0] };
    const integerScale: EditorTransform = { mode: 3, location: [50, 50, 0], scale: [1, 1, 1] };

    const compactAndFree = transformCapabilities([compact, free]);
    expect(kinds(standing("rotate", compactAndFree).gizmo)).toEqual(["ring1"]);
    expect(kinds(standing("scale", compactAndFree).gizmo)).toEqual([]);

    const freeAndIntegerScale = transformCapabilities([free, integerScale]);
    expect(kinds(standing("rotate", freeAndIntegerScale).gizmo)).toEqual([]);
    expect(kinds(standing("scale", freeAndIntegerScale).gizmo)).toEqual(["axis0", "axis1", "axis2", "uniform"]);

    const compactAndIntegerScale = transformCapabilities([compact, integerScale]);
    expect(kinds(standing("rotate", compactAndIntegerScale).gizmo)).toEqual([]);
    expect(kinds(standing("scale", compactAndIntegerScale).gizmo)).toEqual([]);
  });

  it("has nothing to grab while it is down", () => {
    const gizmo = new TransformGizmo(new Scene());
    gizmo.setVisible(true);
    expect(gizmo.handleTargets).toHaveLength(0);
    gizmo.set([0, 0, 0], "translate");
    expect(gizmo.handleTargets.length).toBeGreaterThan(0);
    // Taken away with the selection it belonged to.
    gizmo.set(null, "translate");
    expect(gizmo.handleTargets).toHaveLength(0);
  });

  it("has nothing to grab while edit mode is off", () => {
    const { gizmo } = standing("translate");
    expect(gizmo.handleTargets.length).toBeGreaterThan(0);
    gizmo.setVisible(false);
    expect(gizmo.handleTargets).toHaveLength(0);
  });

  /*
   * The point of the constant screen size: a gizmo that shrank with distance
   * would be unusable across a map, and one that did not would swallow the
   * screen up close. So the same ray -- straight down the middle, where the
   * gizmo is -- has to find a handle from a metre away and from a map away.
   *
   * Which handle is not asserted, and deliberately: the arm pointing nearest
   * the eye is legitimately in front of the centre box, and which one that is
   * depends on where the camera stands.
   */
  it("stays grabbable from across the map", () => {
    const gizmo = new TransformGizmo(new Scene());
    gizmo.setVisible(true);
    gizmo.set([0, 0, 0], "scale");
    for (const distance of [6, 240]) {
      const camera = new PerspectiveCamera(58, 1.6, 0.01, 2500);
      // Off every axis, so no arm is edge-on and the framing is the one a
      // builder actually looks at the map from.
      camera.position.set(distance * 0.5, distance * 0.42, distance * 0.75);
      camera.lookAt(0, 0, 0);
      camera.updateMatrixWorld(true);
      gizmo.faceCamera(camera, 800);
      const raycaster = new Raycaster();
      raycaster.setFromCamera(new Vector2(0, 0), camera);
      const hit = raycaster.intersectObjects(gizmo.handleTargets, false)[0];
      expect(gizmo.handleOf(hit?.object), `at ${distance} m`).not.toBeNull();
    }
  });

  it("reports nothing for an object that is not one of its handles", () => {
    const { gizmo } = standing("translate");
    expect(gizmo.handleOf(null)).toBeNull();
    expect(gizmo.handleOf(undefined)).toBeNull();
    expect(gizmo.handleOf(new Scene())).toBeNull();
  });
});
