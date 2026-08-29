import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Box3, DepthTexture, Matrix4, PerspectiveCamera, Scene, Vector2, Vector3 } from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSceneDepth } from "../scene/actors/ActorMaterial";
import type { EditorActor } from "../editor/actors";
import { actorRenderChange, makeRenderDelta } from "../editor/editDelta";
import { RenderInvalidation } from "../scene/renderInvalidation";
import { SceneController } from "../scene/SceneController";
import { FreeActorBVH } from "../scene/actors/FreeActorBVH";

type ControllerInternals = Record<string, any>;

function depthHarness(): {
  controller: ControllerInternals;
  depthRender: ReturnType<typeof vi.fn>;
  aoRender: ReturnType<typeof vi.fn>;
} {
  const controller = Object.create(SceneController.prototype) as ControllerInternals;
  const depthRender = vi.fn();
  const aoRender = vi.fn();
  Object.assign(controller, {
    invalidation: new RenderInvalidation(),
    renderer: {},
    scene: new Scene(),
    camera: new PerspectiveCamera(58, 1, 0.1, 500),
    depth: {
      active: true,
      render: depthRender,
      texture: new DepthTexture(8, 8),
      viewport: new Vector2(16, 16),
    },
    occlusion: { active: true, render: aoRender },
  });
  return { controller, depthRender, aoRender };
}

afterEach(() => clearSceneDepth());

function actor(id: number, cell: readonly [number, number, number], color: readonly [number, number, number] | null = null): EditorActor {
  return {
    id,
    itemId: 1,
    actorId: 100 + id,
    transform: { mode: 1, cell: [...cell], rotationIndex: 0 },
    color: color ? [...color] : null,
    params: [],
  };
}

function editHarness(voxelized: boolean): {
  controller: ControllerInternals;
  updateDepthPass: ReturnType<typeof vi.fn>;
  invalidateHover: ReturnType<typeof vi.fn>;
} {
  const controller = Object.create(SceneController.prototype) as ControllerInternals;
  const updateDepthPass = vi.fn();
  const invalidateHover = vi.fn();
  Object.assign(controller, {
    invalidation: new RenderInvalidation(),
    overlaySession: 7,
    overlayRevisions: { actors: 0, selection: 0, links: 0, header: 0 },
    overlayActorIds: new Map(),
    overlay: {
      upsert: vi.fn(),
      remove: vi.fn(() => false),
      has: vi.fn(() => false),
      boundsOf: vi.fn(() => false),
      placementBoundsOf: vi.fn(() => false),
    },
    voxels: {
      applyChanges: vi.fn(),
      has: vi.fn(() => voxelized),
    },
    actors: {
      applyHiddenDiff: vi.fn(),
      worldBoundsOf: vi.fn(() => false),
      placementBoundsOf: vi.fn(() => false),
    },
    freeActors: { remove: vi.fn(), upsert: vi.fn() },
    freePlacementSurfaces: { remove: vi.fn(), upsert: vi.fn() },
    sourceFreeActorIds: new Set(),
    updateDepthPass,
    invalidateHover,
  });
  return { controller, updateDepthPass, invalidateHover };
}

describe("SceneController render invalidation integration", () => {
  it("reruns a stationary hover when the active tool changes its hit index", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const drawBrushOutline = vi.fn();
    const showHover = vi.fn();
    const invalidateHover = vi.fn();
    Object.assign(controller, {
      hoverTone: "paint",
      regionOutline: null,
      lastHover: null,
      drawBrushOutline,
      showHover,
      invalidateHover,
    });

    controller.setHoverTone("add");

    expect(controller.hoverTone).toBe("add");
    expect(showHover).toHaveBeenCalledWith(null);
    expect(invalidateHover).toHaveBeenCalledOnce();

    controller.setHoverTone("add");
    expect(invalidateHover).toHaveBeenCalledOnce();
  });

  it("retires the old hover and invalidates a stationary pointer after scene replacement", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const showHover = vi.fn();
    const onEditHover = vi.fn();
    const setBrush = vi.fn();
    Object.assign(controller, {
      lastHover: { id: 17, cell: [1, 2, 3], hitCell: [1, 2, 2], onSurface: true, planeAxis: 2 },
      brushOutline: { kind: "boxes", boxes: [] },
      brushTargetValid: true,
      hoverPointerX: 640,
      hoverPointerY: 360,
      hoverTone: "add",
      gizmos: { setBrush },
      callbacks: { onEditHover },
      showHover,
    });

    controller.resetHoverAfterSceneReplacement();

    expect(controller.lastHover).toBeNull();
    expect(controller.brushOutline).toBeNull();
    expect(controller.brushTargetValid).toBeNull();
    expect(Number.isNaN(controller.hoverPointerX)).toBe(true);
    expect(Number.isNaN(controller.hoverPointerY)).toBe(true);
    expect(setBrush).toHaveBeenCalledWith([], "add");
    expect(showHover).toHaveBeenCalledWith(null);
    expect(onEditHover).toHaveBeenCalledWith(null);
  });

  it("rebuilds source placement bounds from physical parts without indexing pure effects", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const complete = new FreeActorBVH({ fatMargin: 0 });
    const placement = new FreeActorBVH({ fatMargin: 0 });
    Object.assign(controller, {
      overlay: null,
      freeActors: complete,
      freePlacementSurfaces: placement,
      actors: {
        worldBoundsOf: (id: number, target: Box3): boolean => {
          if (id === 17) target.set(new Vector3(-0.5, 0, -0.5), new Vector3(20, 3, 0.5));
          else if (id === 134) target.set(new Vector3(25, 0, -1), new Vector3(35, 10, 1));
          else return false;
          return true;
        },
        placementBoundsOf: (id: number, target: Box3): boolean => {
          if (id !== 17) return false;
          target.set(new Vector3(-0.5, 0, -0.5), new Vector3(0.5, 1, 0.5));
          return true;
        },
      },
    });

    controller.rebuildFreeActorIndexes([17, 134]);

    expect(complete.has(17)).toBe(true);
    expect(complete.has(134)).toBe(true);
    expect(placement.has(17)).toBe(true);
    expect(placement.has(134)).toBe(false);
    const bounds = new Box3();
    expect(placement.boundsOf(17, bounds)).toBe(true);
    expect(bounds.min.toArray()).toEqual([-0.5, 0, -0.5]);
    expect(bounds.max.toArray()).toEqual([0.5, 1, 0.5]);
  });

  it("keeps edited overlay placement bounds synchronized through rebuild, move, and removal", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const complete = new FreeActorBVH({ fatMargin: 0 });
    const placement = new FreeActorBVH({ fatMargin: 0 });
    let fanX = 0;
    const liveIds = new Set([-1, -2]);
    Object.assign(controller, {
      freeActors: complete,
      freePlacementSurfaces: placement,
      actors: {
        worldBoundsOf: vi.fn(() => { throw new Error("edited actors must not fall back to source bounds"); }),
        placementBoundsOf: vi.fn(() => { throw new Error("edited actors must not fall back to source bounds"); }),
      },
      overlay: {
        has: (id: number): boolean => liveIds.has(id),
        boundsOf: (id: number, target: Box3): boolean => {
          if (id === -1) target.set(new Vector3(fanX - 0.5, 0, -0.5), new Vector3(fanX + 20, 3, 0.5));
          else if (id === -2) target.set(new Vector3(25, 0, -1), new Vector3(35, 10, 1));
          else return false;
          return true;
        },
        placementBoundsOf: (id: number, target: Box3): boolean => {
          if (id !== -1) return false;
          target.set(new Vector3(fanX - 0.5, 0, -0.5), new Vector3(fanX + 0.5, 1, 0.5));
          return true;
        },
      },
    });

    controller.rebuildFreeActorIndexes(liveIds);
    expect(complete.has(-1)).toBe(true);
    expect(complete.has(-2)).toBe(true);
    expect(placement.has(-1)).toBe(true);
    expect(placement.has(-2)).toBe(false);

    fanX = 8;
    controller.updateFreeActorIndexes(-1, true);
    const moved = new Box3();
    expect(placement.boundsOf(-1, moved)).toBe(true);
    expect(moved.min.x).toBeCloseTo(7.5, 6);
    expect(moved.max.x).toBeCloseTo(8.5, 6);
    // Reprocessing the pure-effect ring must not accidentally insert it.
    controller.updateFreeActorIndexes(-2, true);
    expect(placement.has(-2)).toBe(false);

    liveIds.delete(-1);
    controller.updateFreeActorIndexes(-1, false);
    expect(complete.has(-1)).toBe(false);
    expect(placement.has(-1)).toBe(false);
  });

  it("reuses one shared depth result when only AO is stale", () => {
    const { controller, depthRender, aoRender } = depthHarness();

    controller.drawSceneDepth();
    controller.drawSceneDepth();
    expect(depthRender).toHaveBeenCalledTimes(1);
    expect(aoRender).toHaveBeenCalledTimes(1);

    controller.invalidation.invalidatePass("ao");
    controller.drawSceneDepth();
    expect(depthRender).toHaveBeenCalledTimes(1);
    expect(aoRender).toHaveBeenCalledTimes(2);
  });

  it("commits depth and AO independently only after each successful draw", () => {
    const { controller, depthRender, aoRender } = depthHarness();
    aoRender.mockImplementationOnce(() => { throw new Error("ao failed"); });

    expect(() => controller.drawSceneDepth()).toThrow("ao failed");
    expect(controller.invalidation.shouldRender("depth")).toBe(false);
    expect(controller.invalidation.shouldRender("ao")).toBe(true);

    controller.drawSceneDepth();
    expect(depthRender).toHaveBeenCalledTimes(1);
    expect(aoRender).toHaveBeenCalledTimes(2);
    expect(controller.invalidation.shouldRender("ao")).toBe(false);

    controller.invalidation.invalidateCamera();
    depthRender.mockImplementationOnce(() => { throw new Error("depth failed"); });
    const originalLayers = controller.camera.layers.mask;
    expect(() => controller.drawSceneDepth()).toThrow("depth failed");
    expect(controller.camera.layers.mask).toBe(originalLayers);
    expect(controller.invalidation.shouldRender("depth")).toBe(true);
  });

  it("reuses shadows and leaves a failed refresh dirty for retry", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const update = vi.fn();
    const render = vi.fn();
    Object.assign(controller, {
      invalidation: new RenderInvalidation(),
      renderer: {},
      scene: new Scene(),
      camera: new PerspectiveCamera(),
      shadows: { active: true, update, render },
      lighting: { sunTravel: new Vector3(1, 1, 0) },
      sceneBounds: { min: [-8, 0, -9], max: [8, 5, 9] },
      actors: {
        worldBounds: vi.fn(() => new Box3(new Vector3(-12, -1, -1), new Vector3(2, 6, 1))),
      },
    });

    controller.drawSunShadows();
    controller.drawSunShadows();
    expect(update).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    const casterBounds = update.mock.calls[0][2] as Box3;
    expect(casterBounds.min.toArray()).toEqual([-12, -1, -9]);
    expect(casterBounds.max.toArray()).toEqual([8, 6, 9]);

    controller.invalidation.invalidateLight();
    render.mockImplementationOnce(() => { throw new Error("shadow failed"); });
    expect(() => controller.drawSunShadows()).toThrow("shadow failed");
    expect(controller.invalidation.shouldRender("shadow")).toBe(true);
  });

  it("advances the camera revision only for actual view or projection changes", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const camera = new PerspectiveCamera(58, 1, 0.1, 500);
    camera.updateMatrixWorld(true);
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    Object.assign(controller, {
      camera,
      invalidation: new RenderInvalidation(),
      cachedViewMatrix: new Matrix4(),
      cachedProjectionMatrix: new Matrix4(),
      cameraSnapshotReady: false,
    });

    controller.trackCameraChanges();
    expect(controller.invalidation.revisions.camera).toBe(1);
    controller.trackCameraChanges();
    expect(controller.invalidation.revisions.camera).toBe(1);

    camera.matrixWorldInverse.elements[12] = 3;
    controller.trackCameraChanges();
    expect(controller.invalidation.revisions.camera).toBe(2);
    camera.fov = 72;
    camera.updateProjectionMatrix();
    controller.trackCameraChanges();
    expect(controller.invalidation.revisions.camera).toBe(3);
  });

  it("throttles streamed voxel commits and forces the settled revision", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    let settled = false;
    const commits = [1, 2, 0, 0, 3, 0, 0];
    const voxels = {
      flushFrame: vi.fn(() => ({ committedTransactions: new Array(commits.shift() ?? 0).fill(1) })),
      get settled() { return settled; },
    };
    Object.assign(controller, {
      invalidation: new RenderInvalidation(),
      voxels,
      voxelAuxPassDirty: false,
      lastVoxelAuxPassRefreshAt: Number.NEGATIVE_INFINITY,
      lastVoxelCommitAt: Number.NEGATIVE_INFINITY,
      voxelEditJobActive: true,
    });

    controller.flushVoxelFrame(0);
    expect(controller.invalidation.revisions.geometry).toBe(1);
    controller.flushVoxelFrame(50);
    controller.flushVoxelFrame(124);
    expect(controller.invalidation.revisions.geometry).toBe(1);
    controller.flushVoxelFrame(250);
    expect(controller.invalidation.revisions.geometry).toBe(2);

    settled = true;
    controller.flushVoxelFrame(260);
    controller.flushVoxelFrame(384);
    expect(controller.invalidation.revisions.geometry).toBe(2);
    controller.setEditJobActive(false);
    controller.flushVoxelFrame(385);
    expect(controller.invalidation.revisions.geometry).toBe(3);
    expect(voxels.flushFrame).toHaveBeenCalledTimes(7);
  });

  it("defers pure voxel deltas but invalidates ordinary actor geometry immediately", () => {
    const before = actor(1, [1, 1, 1], [255, 255, 255]);
    const after = actor(1, [1, 1, 1], [100, 120, 140]);
    const delta = makeRenderDelta(
      7,
      { actors: 0, selection: 0, links: 0, header: 0 },
      { actors: 1, selection: 0, links: 0, header: 0 },
      { actors: [actorRenderChange(1, before, after)!] },
    );

    const voxel = editHarness(true);
    expect(voxel.controller.applyEditDelta(delta)).toBe(true);
    expect(voxel.controller.invalidation.revisions.geometry).toBe(0);
    expect(voxel.updateDepthPass).not.toHaveBeenCalled();
    expect(voxel.invalidateHover).toHaveBeenCalledOnce();

    const ordinary = editHarness(false);
    expect(ordinary.controller.applyEditDelta(delta)).toBe(true);
    expect(ordinary.controller.invalidation.revisions.geometry).toBe(1);
    expect(ordinary.updateDepthPass).toHaveBeenCalledOnce();
    expect(ordinary.invalidateHover).toHaveBeenCalledOnce();

    const streamedOrdinary = editHarness(false);
    streamedOrdinary.controller.setEditJobActive(true);
    expect(streamedOrdinary.controller.applyEditDelta(delta)).toBe(true);
    expect(streamedOrdinary.controller.invalidation.revisions.geometry).toBe(0);
    expect(streamedOrdinary.controller.voxelAuxPassDirty).toBe(true);
    expect(streamedOrdinary.updateDepthPass).toHaveBeenCalledOnce();
  });

  it("invalidates ordinary source visibility before any voxel commit", () => {
    const harness = editHarness(false);
    const delta = makeRenderDelta(
      7,
      { actors: 0, selection: 0, links: 0, header: 0 },
      { actors: 1, selection: 0, links: 0, header: 0 },
      { actors: [actorRenderChange(2, undefined, null)!] },
    );

    expect(harness.controller.applyEditDelta(delta)).toBe(true);
    expect(harness.controller.invalidation.revisions.geometry).toBe(1);
    expect(harness.updateDepthPass).toHaveBeenCalledOnce();
  });

  it("keeps standalone Prefab actors in the immediate overlay even when they are voxel eligible", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const staged = actor(-1, [4, 2, 7]);
    const resetEdits = vi.fn();
    const voxelHas = vi.fn(() => true);
    const upsert = vi.fn();
    const rebuildFreeActorIndexes = vi.fn();
    Object.assign(controller, {
      prefabStageActive: true,
      overlaySession: null,
      overlayRevisions: { actors: 0, selection: 0, links: 0, header: 0 },
      overlayActorIds: new Map(),
      overlay: { clear: vi.fn(), upsert },
      voxels: { resetEdits, has: voxelHas },
      actors: { setHiddenRecords: vi.fn() },
      sourceFreeActorIds: new Set([10, 11, 12]),
      rebuildFreeActorIndexes,
      invalidation: new RenderInvalidation(),
      updateDepthPass: vi.fn(),
      invalidateHover: vi.fn(),
    });

    expect(controller.resetEditOverlay(
      9,
      { actors: 1, selection: 0, links: 0, header: 0 },
      [staged],
      [],
    )).toBe(true);

    expect(resetEdits).toHaveBeenCalledWith([], []);
    expect(voxelHas).not.toHaveBeenCalled();
    expect(upsert).toHaveBeenCalledWith(staged);
    expect(rebuildFreeActorIndexes).toHaveBeenCalledOnce();
    expect([...(rebuildFreeActorIndexes.mock.calls[0][0] as Set<number>)]).toEqual([-1]);
  });

  it("keeps standalone Prefab deltas out of the voxel worker", () => {
    const before = actor(-1, [1, 1, 1], [255, 255, 255]);
    const after = actor(-1, [2, 1, 1], [100, 120, 140]);
    const delta = makeRenderDelta(
      7,
      { actors: 0, selection: 0, links: 0, header: 0 },
      { actors: 1, selection: 0, links: 0, header: 0 },
      { actors: [actorRenderChange(-1, before, after)!] },
    );
    const harness = editHarness(true);
    harness.controller.prefabStageActive = true;

    expect(harness.controller.applyEditDelta(delta)).toBe(true);
    expect(harness.controller.voxels.applyChanges).not.toHaveBeenCalled();
    expect(harness.controller.voxels.has).not.toHaveBeenCalled();
    expect(harness.controller.overlay.upsert).toHaveBeenCalledWith(after);
    expect(harness.controller.invalidation.revisions.geometry).toBe(1);
    expect(harness.updateDepthPass).toHaveBeenCalledOnce();
  });

  it("contains a failed voxel reset before mutating the ordinary overlay", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const clear = vi.fn();
    const resetEdits = vi.fn(() => { throw new Error("occupied destination"); });
    Object.assign(controller, {
      overlaySession: 7,
      overlay: { clear },
      voxels: { resetEdits },
    });

    expect(controller.resetEditOverlay(
      7,
      { actors: 1, selection: 0, links: 0, header: 0 },
      [],
      [],
    )).toBe(false);

    expect(resetEdits).toHaveBeenCalledOnce();
    expect(controller.overlaySession).toBeNull();
    expect(clear).not.toHaveBeenCalled();
  });

  it("keeps resize, frame, edit, voxel and context paths on the cache protocol", () => {
    const source = readFileSync(join(process.cwd(), "src/scene/SceneController.ts"), "utf8");
    const resize = source.slice(source.indexOf("  private resize(): void"), source.indexOf("  private animate ="));
    const animate = source.slice(source.indexOf("  private animate ="), source.indexOf("  private applyEnvironment(): void"));
    const load = source.slice(source.indexOf("  load("), source.indexOf("  private updateDepthPass"));
    const edits = source.slice(source.indexOf("  clearEditOverlay()"), source.indexOf("  private invalidateHover"));

    expect(resize.indexOf("this.invalidation.resized()")).toBeLessThan(resize.indexOf("this.drawSunShadows()"));
    expect(resize).toContain("this.trackCameraChanges()");
    expect(animate).toContain("this.trackCameraChanges()");
    expect(animate).toContain("this.invalidation.beginFrame(");
    expect(animate).toContain("this.flushVoxelFrame(performance.now())");
    expect(load).toContain("this.invalidation.invalidateGeometry()");
    expect(load).toContain("this.resetHoverAfterSceneReplacement()");
    expect(edits.match(/this\.invalidation\.invalidateGeometry\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(source.match(/this\.invalidation\.contextChanged\(\)/g)?.length).toBeGreaterThanOrEqual(2);
  });
});
