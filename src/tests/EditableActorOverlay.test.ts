// @vitest-environment node
import {
  Box3,
  Color,
  Matrix4,
  PerspectiveCamera,
  Quaternion,
  Scene,
  Vector3,
  BoxGeometry,
  type BatchedMesh,
  type BufferGeometry,
} from "three";
import { describe, expect, it, vi } from "vitest";
import type { ItemCatalogEntry } from "../api/contracts";
import type { AssetPart } from "../api/loadAssetMap";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { EditorActor } from "../editor/actors";
import { sceneToUeLocation, ueLocationToScene } from "../editor/transform";
import {
  EditableActorOverlay,
  type EditableActorOverlayResources,
} from "../scene/actors/EditableActorOverlay";

const ASSET_KEY = "block";

function part(assetKey = ASSET_KEY, component?: string): AssetPart {
  return {
    assetKey,
    component,
    mode: "opaque",
    opacity: 1,
    alphaTest: 0,
    twoSided: false,
    diffuse: "",
    normal: "",
    orm: "",
    ormPacking: "ORM",
    tint: [1, 1, 1],
    unlit: false,
    characterSilhouette: false,
    uvTiling: [1, 1],
    uvPan: [0, 0],
    mask: "",
    maskChannel: "r",
    maskIntensity: 1,
    maskTiling: [1, 1],
    maskOffset: [0, 0],
    maskPan: [0, 0],
    maskClamp: [false, false],
    depthFade: 0,
    flame: null,
    water: null,
    rangeFade: null,
    animation: null,
  };
}

function item(id: number, overrides: Partial<ItemCatalogEntry> = {}): ItemCatalogEntry {
  return {
    id,
    category: "BaseAtom",
    colorable: true,
    customProperty: [],
    paramScale: null,
    ...overrides,
  } as unknown as ItemCatalogEntry;
}

function catalog(entries: readonly ItemCatalogEntry[]): ItemLookup {
  return {
    byId: new Map(entries.map((entry) => [entry.id, entry])),
    paintableItemIds: entries.filter((entry) => entry.colorable).map((entry) => entry.id),
    itemParams: {},
    attributeById: new Map(),
  };
}

function resources(
  partsByItemId: ReadonlyMap<number, readonly AssetPart[]>,
  geometryByAssetKey: ReadonlyMap<string, BufferGeometry>,
  items: readonly ItemCatalogEntry[] = [item(1)],
): EditableActorOverlayResources {
  return {
    assets: { partsByItemId: new Map([...partsByItemId].map(([id, parts]) => [id, [...parts]])) },
    library: { geometryByAssetKey: new Map(geometryByAssetKey), triangleCount: 0 },
    textures: null,
    catalog: catalog(items),
  };
}

function actor(
  id: number,
  scenePosition: readonly [number, number, number] = [0, 0, 0],
  overrides: Partial<EditorActor> = {},
): EditorActor {
  return {
    id,
    itemId: 1,
    actorId: 1,
    transform: {
      mode: 2,
      location: sceneToUeLocation(scenePosition),
      scale: [1, 1, 1],
      rotation: [0, 0, 0],
    },
    color: null,
    params: [],
    ...overrides,
  };
}

interface LocatedSlot {
  mesh: BatchedMesh;
  instanceId: number;
}

function slotsOf(overlay: EditableActorOverlay, actorId: number): LocatedSlot[] {
  const slots: LocatedSlot[] = [];
  for (const mesh of overlay.meshes) {
    for (let instanceId = 0; instanceId < mesh.maxInstanceCount; instanceId += 1) {
      if (overlay.idAt(mesh, instanceId) === actorId) slots.push({ mesh, instanceId });
    }
  }
  return slots;
}

function look(camera: PerspectiveCamera, at: Vector3): PerspectiveCamera {
  camera.position.set(at.x, at.y + 2, at.z + 10);
  camera.lookAt(at);
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

describe("editable actor overlay", () => {
  it.each([
    { glassScale: [1, 0, 0] as [number, number, number], axis: 1, verticalOffset: 0 },
    { glassScale: [0, 1, 0] as [number, number, number], axis: 0, verticalOffset: 0 },
    { glassScale: [0, 0, 1] as [number, number, number], axis: 2, verticalOffset: 0.5 },
  ])("renders glass $glassScale on the matching collision axis", ({ glassScale, axis, verticalOffset }) => {
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(new Map([[63, [part()]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]]), [item(63)]),
    );
    overlay.upsert(actor(1, [4, 5, 6], {
      itemId: 63,
      transform: { mode: 3, location: sceneToUeLocation([4, 5, 6]), scale: glassScale },
    }));

    const slot = slotsOf(overlay, 1)[0];
    const matrix = overlay.matrixAt(slot.mesh, slot.instanceId, new Matrix4())!;
    const displayPosition = new Vector3().setFromMatrixPosition(matrix).toArray();
    const displayScale = new Vector3().setFromMatrixScale(matrix).toArray();
    const expectedPosition = ueLocationToScene(sceneToUeLocation([4, 5, 6]));
    expectedPosition[1] += verticalOffset;
    expect(displayPosition).toEqual(expectedPosition);
    expect(displayScale[axis]).toBeCloseTo(1, 5);
    expect(displayScale.filter((value, index) => index !== axis).every((value) => Math.abs(value - 0.04) < 1e-5)).toBe(true);
    overlay.dispose();
  });

  it("uses the ordinary display matrix for thick Mode 3 glass", () => {
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(new Map([[63, [part()]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]]), [item(63)]),
    );
    const location: [number, number, number] = [4, 5, 6];
    const scale: [number, number, number] = [1, 2, 3];
    overlay.upsert(actor(1, location, {
      itemId: 63,
      transform: { mode: 3, location: sceneToUeLocation(location), scale },
    }));

    const slot = slotsOf(overlay, 1)[0];
    const matrix = overlay.matrixAt(slot.mesh, slot.instanceId, new Matrix4())!;
    const position = new Vector3();
    const actualScale = new Vector3();
    const rotation = new Quaternion();
    matrix.decompose(position, rotation, actualScale);

    expect(position.toArray()).toEqual(ueLocationToScene(sceneToUeLocation(location)));
    expect(actualScale.toArray()).toEqual([scale[0], scale[2], scale[1]]);
    overlay.dispose();
  });

  it("centers the visible zero-scale glass mesh on its collision location", () => {
    const geometry = new BoxGeometry(1, 1, 1).translate(0, 0, 0.5);
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(new Map([[63, [part()]]]), new Map([[ASSET_KEY, geometry]]), [item(63)]),
    );
    overlay.upsert(actor(1, [4, 5, 6], {
      itemId: 63,
      transform: { mode: 3, location: sceneToUeLocation([4, 5, 6]), scale: [0, 1, 0] },
    }));

    const bounds = new Box3();
    expect(overlay.boundsOf(1, bounds)).toBe(true);
    expect(bounds.min.x).toBeCloseTo(3.5, 6);
    expect(bounds.max.x).toBeCloseTo(4.5, 6);
    overlay.dispose();
  });

  it("retains raw linear float dye above white and below zero", () => {
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(new Map([[1, [part()]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]])),
    );
    overlay.upsert(actor(1, [0, 0, 0], { color: [1000000, -2, 0.25] }));
    const slot = slotsOf(overlay, 1)[0];
    const color = new Color();
    slot.mesh.getColorAt(slot.instanceId, color);
    expect(color.toArray()).toEqual([1000000, -2, 0.25]);
    overlay.dispose();
  });

  it("updates transforms and dye in the same stable slot", () => {
    const scene = new Scene();
    const overlay = new EditableActorOverlay(
      scene,
      resources(new Map([[1, [part()]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]])),
      { chunkSize: 4 },
    );
    overlay.upsert(actor(1, [0.25, 0, 0], { color: [1, 0, 0] }));
    const original = slotsOf(overlay, 1)[0];

    overlay.upsert(actor(1, [1.25, 0, 0], { color: [0, 0, 1] }));
    const updated = slotsOf(overlay, 1)[0];
    const matrix = overlay.matrixAt(updated.mesh, updated.instanceId, new Matrix4())!;
    const color = new Color();
    updated.mesh.getColorAt(updated.instanceId, color);

    expect(updated).toEqual(original);
    expect(new Vector3().setFromMatrixPosition(matrix).x).toBeCloseTo(1.25, 6);
    expect(color.toArray()).toEqual([0, 0, 1]);
    expect(overlay.pageCount).toBe(1);
    overlay.dispose();
  });

  it("reuses a deleted BatchedMesh slot while the page remains alive", () => {
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(new Map([[1, [part()]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]])),
      { pageCapacity: 2 },
    );
    overlay.upsert(actor(1));
    overlay.upsert(actor(2, [1, 0, 0]));
    const removed = slotsOf(overlay, 1)[0];
    const retained = slotsOf(overlay, 2)[0];

    expect(overlay.remove(1)).toBe(true);
    overlay.upsert(actor(3, [2, 0, 0]));
    const reused = slotsOf(overlay, 3)[0];

    expect(reused).toEqual(removed);
    expect(overlay.idAt(retained.mesh, retained.instanceId)).toBe(2);
    expect(overlay.pageCount).toBe(1);
    expect(overlay.instanceCount).toBe(2);
    overlay.dispose();
  });

  it("migrates only when an actor crosses a spatial chunk", () => {
    const scene = new Scene();
    const overlay = new EditableActorOverlay(
      scene,
      resources(new Map([[1, [part()]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]])),
      { chunkSize: 2 },
    );
    overlay.upsert(actor(1, [0.25, 0, 0]));
    const before = slotsOf(overlay, 1)[0];

    overlay.upsert(actor(1, [2.25, 0, 0]));
    const after = slotsOf(overlay, 1)[0];

    expect(after.mesh).not.toBe(before.mesh);
    expect(overlay.idAt(before.mesh, before.instanceId)).toBeUndefined();
    expect(scene.children).not.toContain(before.mesh);
    expect(scene.children).toContain(after.mesh);
    expect(overlay.pageCount).toBe(1);
    overlay.dispose();
  });

  it("keeps every prefab part pickable and unions their world bounds", () => {
    const body = "body";
    const arm = "arm";
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(
        new Map([[1, [part(body), part(arm)]]]),
        new Map([
          [body, new BoxGeometry(1, 1, 1).translate(0, 0.5, 0)],
          [arm, new BoxGeometry(2, 1, 1).translate(2, 0.5, 0)],
        ]),
      ),
    );
    overlay.upsert(actor(7, [5, 0, 0]));
    const bounds = new Box3();

    expect(slotsOf(overlay, 7)).toHaveLength(2);
    expect(overlay.pickableMeshes).toHaveLength(2);
    expect(overlay.boundsOf(7, bounds)).toBe(true);
    expect(bounds.min.x).toBeCloseTo(4.5, 6);
    expect(bounds.max.x).toBeCloseTo(8, 6);
    overlay.dispose();
  });

  it("indexes only physical prefab parts as placement surfaces after edits", () => {
    const body = { ...part("fan-body"), blocksPlacement: true };
    const trail = { ...part("fan-trail"), mode: "additive" as const, blocksPlacement: false };
    const ring = { ...part("flight-ring"), mode: "masked" as const, blocksPlacement: false };
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(
        new Map([[17, [body, trail]], [134, [ring]]]),
        new Map([
          ["fan-body", new BoxGeometry(1, 1, 1).translate(0, 0.5, 0)],
          ["fan-trail", new BoxGeometry(20, 3, 3).translate(10, 1.5, 0)],
          ["flight-ring", new BoxGeometry(10, 10, 2).translate(0, 5, 0)],
        ]),
        [item(17), item(134)],
      ),
    );
    overlay.upsert(actor(-1, [0, 0, 0], { itemId: 17 }));
    overlay.upsert(actor(-2, [30, 0, 0], { itemId: 134 }));

    const complete = new Box3();
    const physical = new Box3();
    expect(overlay.boundsOf(-1, complete)).toBe(true);
    expect(complete.max.x).toBeCloseTo(20, 6);
    expect(overlay.placementBoundsOf(-1, physical)).toBe(true);
    expect(physical.min.toArray()).toEqual([-0.5, 0, -0.5]);
    expect(physical.max.toArray()).toEqual([0.5, 1, 0.5]);

    expect(overlay.boundsOf(-2, complete)).toBe(true);
    expect(overlay.placementBoundsOf(-2, physical)).toBe(false);
    expect(physical.isEmpty()).toBe(true);
    overlay.dispose();
  });

  it("applies parameter-driven scale only to the matching component", () => {
    const body = "body";
    const ring = "ring";
    const turret = item(199, {
      customProperty: [6, 7, 8, 10, 11, 28, 29],
      paramScale: {
        attribute: "TurretAttackRange",
        attributeId: 8,
        ratio: 0.001,
        components: ["ParticleSystem_GEN_VARIABLE"],
      },
    });
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(
        new Map([[199, [part(body, "PrefabSMComponent"), part(ring, "ParticleSystem_GEN_VARIABLE/ball_ground")]]]),
        new Map([[body, new BoxGeometry(1, 1, 1)], [ring, new BoxGeometry(20, 20, 20)]]),
        [turret],
      ),
    );
    overlay.upsert(actor(1, [0, 0, 0], {
      itemId: 199,
      params: [15000, 1, 4000, 3, 3, 0, 0],
    }));

    const scales = slotsOf(overlay, 1).map(({ mesh, instanceId }) => {
      const local = overlay.localBoundsAt(mesh, instanceId)!;
      const width = local.max.x - local.min.x;
      const matrix = overlay.matrixAt(mesh, instanceId, new Matrix4())!;
      return [width, new Vector3().setFromMatrixScale(matrix).x] as const;
    });
    expect(scales.find(([width]) => width === 1)?.[1]).toBeCloseTo(1, 6);
    expect(scales.find(([width]) => width === 20)?.[1]).toBeCloseTo(4, 6);
    const local = overlay.localBoundsOfActor(actor(1, [0, 0, 0], {
      itemId: 199,
      params: [15000, 1, 4000, 3, 3, 0, 0],
    }));
    expect(local.map((bounds) => bounds.getSize(new Vector3()).x)).toEqual([1, 80]);
    expect(overlay.localBoundsOfActor(actor(1, [0, 0, 0], {
      itemId: 199,
      params: [15000, 1, 2000, 3, 3, 0, 0],
    })).map((bounds) => bounds.getSize(new Vector3()).x)).toEqual([1, 40]);
    overlay.dispose();
  });

  it("falls back atomically to the shared two-part marker", () => {
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(new Map([[1, [part("missing")]]]), new Map()),
    );
    overlay.upsert(actor(1));

    expect(overlay.actorCount).toBe(1);
    expect(overlay.instanceCount).toBe(2);
    expect(slotsOf(overlay, 1)).toHaveLength(2);
    expect(slotsOf(overlay, 1).every(({ mesh, instanceId }) => overlay.localBoundsAt(mesh, instanceId) !== null)).toBe(true);
    overlay.dispose();
  });

  it("reports time-varying surfaces only while they are populated", () => {
    const animated = { ...part(), diffuse: "scrolling", uvPan: [0.5, 0] as [number, number] };
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(new Map([[1, [animated]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]])),
    );

    expect(overlay.needsAnimation).toBe(false);
    overlay.upsert(actor(1));
    expect(overlay.needsAnimation).toBe(true);
    overlay.clear();
    expect(overlay.needsAnimation).toBe(false);
    overlay.dispose();
  });

  it("culls page bounds and releases scene-owned resources", () => {
    const scene = new Scene();
    const overlay = new EditableActorOverlay(
      scene,
      resources(new Map([[1, [part()]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]])),
      { chunkSize: 10 },
    );
    overlay.upsert(actor(1));
    overlay.upsert(actor(2, [100, 0, 0]));
    const camera = look(new PerspectiveCamera(58, 1, 0.1, 500), new Vector3());
    overlay.updateCulling(camera);

    expect(overlay.pageCount).toBe(2);
    expect(overlay.visiblePageCount).toBe(1);
    overlay.setVisible(false);
    expect(overlay.visiblePageCount).toBe(0);
    overlay.setVisible(true);
    expect(overlay.visiblePageCount).toBe(1);

    const meshes = [...overlay.meshes];
    const meshDisposals = meshes.map((mesh) => vi.spyOn(mesh, "dispose"));
    const materialDisposal = vi.spyOn(meshes[0].material, "dispose");
    overlay.dispose();

    expect(meshDisposals.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
    expect(materialDisposal).toHaveBeenCalledOnce();
    expect(scene.children).toHaveLength(0);
    expect(overlay.actorCount).toBe(0);
    expect(overlay.pageCount).toBe(0);
    expect(overlay.pickableMeshes).toEqual([]);
    expect(() => overlay.upsert(actor(3))).toThrow(/disposed/);
  });

  it("skips a repeated camera while edits update page visibility immediately", () => {
    const overlay = new EditableActorOverlay(
      new Scene(),
      resources(new Map([[1, [part()]]]), new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]])),
      { chunkSize: 10 },
    );
    overlay.upsert(actor(1));
    overlay.upsert(actor(2, [100, 0, 0]));
    const camera = look(new PerspectiveCamera(58, 1, 0.1, 500), new Vector3());
    const frustum = (overlay as unknown as { frustum: { intersectsBox: (box: Box3) => boolean } }).frustum;
    const intersects = vi.spyOn(frustum, "intersectsBox");

    overlay.updateCulling(camera);
    const firstWalk = intersects.mock.calls.length;
    expect(firstWalk).toBe(overlay.pageCount);
    expect(overlay.visiblePageCount).toBe(1);
    overlay.updateCulling(camera);
    expect(intersects).toHaveBeenCalledTimes(firstWalk);

    overlay.upsert(actor(2, [1, 0, 0]));
    expect(overlay.pageCount).toBe(1);
    expect(overlay.visiblePageCount).toBe(1);
    const afterMove = intersects.mock.calls.length;
    overlay.updateCulling(camera);
    expect(intersects).toHaveBeenCalledTimes(afterMove);

    overlay.upsert(actor(2, [100, 0, 0]));
    expect(overlay.pageCount).toBe(2);
    expect(overlay.visiblePageCount).toBe(1);
    overlay.dispose();
  });
});
