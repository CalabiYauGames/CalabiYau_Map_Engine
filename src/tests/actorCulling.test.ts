import { BoxGeometry, Euler, Matrix4, PerspectiveCamera, Quaternion, Scene, ShaderLib, Texture, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import type { AssetPart } from "../api/loadAssetMap";
import { ActorBatch, stabilizeActorMatrix, tilesByInstanceScale } from "../scene/actors/ActorBatch";
import type { DecodedChunk } from "../workers/sceneDecoder.types";

const ASSET_KEY = "block";

function part(overrides: Partial<AssetPart> = {}): AssetPart {
  return {
    assetKey: ASSET_KEY,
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
    ...overrides,
  };
}

/** One chunk holding actors at the given positions, one record each. */
function chunk(key: string, positions: [number, number, number][], firstRecord: number): DecodedChunk {
  const matrices = new Float32Array(positions.length * 16);
  const colors = new Float32Array(positions.length * 3).fill(1);
  const recordIndexes = new Uint32Array(positions.length);
  const itemIds = new Uint16Array(positions.length).fill(1);
  const bounds: [number, number, number, number, number, number] = [
    Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity,
  ];
  positions.forEach(([x, y, z], index) => {
    matrices.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1], index * 16);
    recordIndexes[index] = firstRecord + index;
    bounds[0] = Math.min(bounds[0], x - 0.5);
    bounds[1] = Math.min(bounds[1], y);
    bounds[2] = Math.min(bounds[2], z - 0.5);
    bounds[3] = Math.max(bounds[3], x + 0.5);
    bounds[4] = Math.max(bounds[4], y + 1);
    bounds[5] = Math.max(bounds[5], z + 0.5);
  });
  return { key, matrices, colors, recordIndexes, itemIds, bounds };
}

/** A batch of two chunks a hundred metres apart on X, one actor in each. */
function twoChunkBatch(): { batch: ActorBatch; camera: PerspectiveCamera } {
  const batch = new ActorBatch(new Scene());
  batch.build(
    [chunk("0:0:0", [[0, 0, 0]], 0), chunk("3:0:0", [[100, 0, 0]], 1)],
    new Map([[1, [part()]]]),
    new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1).translate(0, 0.5, 0)]]),
  );
  const camera = new PerspectiveCamera(58, 1, 0.1, 500);
  return { batch, camera };
}

/** Aim the camera at a point from ten metres back, matrices settled. */
function look(camera: PerspectiveCamera, at: Vector3): PerspectiveCamera {
  camera.position.set(at.x, at.y + 2, at.z + 10);
  camera.lookAt(at);
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

describe("actor chunk culling", () => {
  it("tiles only repeatable building surfaces by their instance scale", () => {
    const categories = new Map<number, string>([
      [1, "BaseAtom"],
      [7, "FunctionPrefab"],
      [89, "ConnectPrefab"],
      [92, "ConnectPrefab"],
    ]);
    expect(tilesByInstanceScale(1, categories, "PrefabSMComponent")).toBe(true);
    expect(tilesByInstanceScale(7, categories, "PrefabSMComponent")).toBe(true);
    expect(tilesByInstanceScale(89, categories, "AtomComponent")).toBe(false);
    expect(tilesByInstanceScale(92, categories, "PlaneComponent")).toBe(false);
    // Without a catalog row, only components authored as stretchable surfaces
    // retain per-cell tiling. Unknown prefab pieces keep their mesh UVs.
    expect(tilesByInstanceScale(1, null, "AtomComponent")).toBe(true);
    expect(tilesByInstanceScale(5, null, "TriggerComponent")).toBe(true);
    expect(tilesByInstanceScale(7, null, "PlaneComponent")).toBe(true);
    expect(tilesByInstanceScale(89, null, "PrefabSMComponent")).toBe(false);
    expect(tilesByInstanceScale(92, null, "LeftMesh_GEN_VARIABLE")).toBe(false);
    expect(tilesByInstanceScale(92, new Map([[1, "BaseAtom"]]), "RightMesh_GEN_VARIABLE")).toBe(false);
  });

  for (const [caseName, categories] of [
    ["the item catalog is missing", null],
    ["the item catalog has no door rows", new Map<number, string>([[1, "BaseAtom"]])],
  ] as const) {
    it(`keeps both machine-door actors on mesh UVs when ${caseName}`, () => {
      const batch = new ActorBatch(new Scene());
      const decoded = chunk("0:0:0", [[0, 0, 0], [5, 0, 0]], 0);
      decoded.itemIds.set([89, 92]);
      decoded.matrices.set(new Matrix4().makeScale(3, 2, 4).elements, 0);
      decoded.matrices.set(new Matrix4().compose(
        new Vector3(5, 0, 0),
        new Quaternion(),
        new Vector3(2, 3, 1.5),
      ).elements, 16);

      const texturePath = "/Game/Door_D.Door_D";
      const kitParts = [
        part({ assetKey: "door-switch", component: "PrefabSMComponent", diffuse: texturePath }),
        part({ assetKey: "door-inner", component: "InnerCicle_GEN_VARIABLE", diffuse: texturePath }),
        part({ assetKey: "door-outer", component: "OuterCircle_GEN_VARIABLE", diffuse: texturePath }),
      ];
      const doorParts = [
        part({ assetKey: "door-frame", component: "PrefabSMComponent", diffuse: texturePath }),
        part({ assetKey: "door-left", component: "LeftMesh_GEN_VARIABLE", diffuse: texturePath }),
        part({ assetKey: "door-right", component: "RightMesh_GEN_VARIABLE", diffuse: texturePath }),
      ];
      const geometry = new Map(
        [...kitParts, ...doorParts].map((piece) => [piece.assetKey, new BoxGeometry(1, 1, 1)]),
      );
      batch.build(
        [decoded],
        new Map([[89, kitParts], [92, doorParts]]),
        geometry,
        new Map([[texturePath, new Texture()]]),
        categories,
      );

      expect(batch.meshes).toHaveLength(1);
      const shader = {
        vertexShader: ShaderLib.standard.vertexShader,
        fragmentShader: ShaderLib.standard.fragmentShader,
        uniforms: {},
      };
      batch.meshes[0].material.onBeforeCompile(shader as never, null as never);
      expect(batch.meshes[0].material.customProgramCacheKey()).toContain("tiling-mesh");
      expect(shader.vertexShader).toContain("vec2 cells = vec2( 1.0 );");
      expect(shader.vertexShader).not.toContain("length( batchingMatrix[ 0 ].xyz )");
    });
  }

  it("puts a block and a prefab with the same material in separate UV batches", () => {
    const batch = new ActorBatch(new Scene());
    const decoded = chunk("0:0:0", [[0, 0, 0], [2, 0, 0]], 0);
    decoded.itemIds.set([1, 92]);
    const textured = part({ diffuse: "/Game/T.T" });
    batch.build(
      [decoded],
      new Map([[1, [textured]], [92, [textured]]]),
      new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]]),
      new Map([["/Game/T.T", new Texture()]]),
      new Map([[1, "BaseAtom"], [92, "ConnectPrefab"]]),
    );

    expect(batch.meshes).toHaveLength(2);
    const shaders = batch.meshes.map((mesh) => {
      const shader = {
        vertexShader: ShaderLib.standard.vertexShader,
        fragmentShader: ShaderLib.standard.fragmentShader,
        uniforms: {},
      };
      mesh.material.onBeforeCompile(shader as never, null as never);
      return { key: mesh.material.customProgramCacheKey(), vertex: shader.vertexShader };
    });
    expect(new Set(shaders.map((shader) => shader.key)).size).toBe(2);
    expect(shaders.some((shader) => shader.vertex.includes("length( batchingMatrix[ 0 ].xyz )"))).toBe(true);
    expect(shaders.some((shader) => shader.vertex.includes("vec2 cells = vec2( 1.0 );"))).toBe(true);
  });

  it("keeps zero-scale instance columns finite before they reach the GPU", () => {
    const transform = new Matrix4().compose(
      new Vector3(7, -3, 11),
      new Quaternion().setFromEuler(new Euler(0.37, -0.82, 0.19)),
      new Vector3(0, 2, 3),
    );
    const stable = stabilizeActorMatrix(transform.clone());
    const elements = stable.elements;
    const lengths = [0, 1, 2].map((column) => Math.hypot(
      elements[column * 4],
      elements[column * 4 + 1],
      elements[column * 4 + 2],
    ));
    expect(lengths[0]).toBeCloseTo(1e-6, 12);
    expect(lengths[1]).toBeCloseTo(2, 12);
    expect(lengths[2]).toBeCloseTo(3, 12);
    expect(elements.slice(12, 15)).toEqual([7, -3, 11]);
    expect(elements.every(Number.isFinite)).toBe(true);
  });

  it("uploads stabilized matrices while retaining the actor's flat appearance", () => {
    const batch = new ActorBatch(new Scene());
    const decoded = chunk("0:0:0", [[0, 0, 0]], 0);
    decoded.matrices.set(new Matrix4().makeScale(1, 0, 1).elements);
    batch.build(
      [decoded],
      new Map([[1, [part()]]]),
      new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1)]]),
    );
    const uploaded = batch.meshes[0].getMatrixAt(0, new Matrix4());
    const elements = uploaded.elements;
    expect(Math.hypot(elements[4], elements[5], elements[6])).toBeCloseTo(1e-6, 12);
    expect(elements.every(Number.isFinite)).toBe(true);
    expect(batch.worldBounds()?.getSize(new Vector3()).y).toBeCloseTo(1e-6, 12);
  });

  it("draws the chunk in front of the camera and drops the one behind", () => {
    const { batch, camera } = twoChunkBatch();
    const [mesh] = batch.meshes;

    batch.updateCulling(look(camera, new Vector3(0, 0, 0)));
    expect(batch.visibleChunkCount).toBe(1);
    expect(mesh.getVisibleAt(0)).toBe(true);
    expect(mesh.getVisibleAt(1)).toBe(false);

    batch.updateCulling(look(camera, new Vector3(100, 0, 0)));
    expect(batch.visibleChunkCount).toBe(1);
    expect(mesh.getVisibleAt(0)).toBe(false);
    expect(mesh.getVisibleAt(1)).toBe(true);
  });

  it("hands solid layers' culling to the batch and leaves blended ones to three", () => {
    const batch = new ActorBatch(new Scene());
    batch.build(
      [chunk("0:0:0", [[0, 0, 0]], 0)],
      new Map([[1, [part(), part({ mode: "translucent", opacity: 0.5 })]]]),
      new Map([[ASSET_KEY, new BoxGeometry(1, 1, 1).translate(0, 0.5, 0)]]),
    );
    const [solid, blended] = batch.meshes;
    expect([solid.perObjectFrustumCulled, solid.sortObjects]).toEqual([false, false]);
    // The blend has to reach the frame in depth order, which is what three's own
    // loop is computing; it still skips whatever the chunk cull has hidden.
    expect([blended.perObjectFrustumCulled, blended.sortObjects]).toEqual([true, true]);
  });

  it("keeps an editor-hidden record hidden across a chunk leaving and returning", () => {
    const { batch, camera } = twoChunkBatch();
    const [mesh] = batch.meshes;
    batch.updateCulling(look(camera, new Vector3(0, 0, 0)));
    batch.setHiddenRecords([0]);
    expect(mesh.getVisibleAt(0)).toBe(false);

    // Away and back: the culler must not resurrect what the overlay has taken
    // over, or a moved block would leave a copy of itself behind.
    batch.updateCulling(look(camera, new Vector3(100, 0, 0)));
    batch.updateCulling(look(camera, new Vector3(0, 0, 0)));
    expect(mesh.getVisibleAt(0)).toBe(false);

    batch.setHiddenRecords([]);
    expect(mesh.getVisibleAt(0)).toBe(true);
  });

  it("keeps records outside a preview prefix hidden across culling updates", () => {
    const { batch, camera } = twoChunkBatch();
    const [mesh] = batch.meshes;
    batch.showRecordPrefix(1);
    expect(mesh.getVisibleAt(0)).toBe(true);
    expect(mesh.getVisibleAt(1)).toBe(false);

    batch.updateCulling(look(camera, new Vector3(100, 0, 0)));
    expect(mesh.getVisibleAt(0)).toBe(false);
    expect(mesh.getVisibleAt(1)).toBe(false);

    batch.updateCulling(look(camera, new Vector3(0, 0, 0)));
    expect(mesh.getVisibleAt(0)).toBe(true);
    expect(mesh.getVisibleAt(1)).toBe(false);
  });

  it("intersects preview prefixes with editor-hidden records in either update order", () => {
    const { batch } = twoChunkBatch();
    const [mesh] = batch.meshes;

    batch.showRecordPrefix(1);
    batch.setHiddenRecords([1]);
    batch.setHiddenRecords([]);
    expect(mesh.getVisibleAt(0)).toBe(true);
    expect(mesh.getVisibleAt(1)).toBe(false);

    batch.setHiddenRecords([0]);
    batch.showRecordPrefix(null);
    expect(mesh.getVisibleAt(0)).toBe(false);
    expect(mesh.getVisibleAt(1)).toBe(true);
  });

  it("does not show a record the culler has put away when the editor releases it", () => {
    const { batch, camera } = twoChunkBatch();
    const [mesh] = batch.meshes;
    batch.updateCulling(look(camera, new Vector3(0, 0, 0)));
    batch.setHiddenRecords([1]);
    batch.setHiddenRecords([]);
    expect(mesh.getVisibleAt(1)).toBe(false);
  });

  it("sizes a chunk by the geometry it actually draws, not by the placeholder box", () => {
    const batch = new ActorBatch(new Scene());
    // A tree-sized asset at the origin: the decoder can only estimate a unit
    // box for it, and a box that small culls it away while it is on screen.
    batch.build(
      [chunk("0:0:0", [[0, 0, 0]], 0)],
      new Map([[1, [part()]]]),
      new Map([[ASSET_KEY, new BoxGeometry(20, 30, 20).translate(0, 15, 0)]]),
    );
    const camera = new PerspectiveCamera(58, 1, 0.1, 500);
    // Level with the canopy and well above the actor's own origin.
    camera.position.set(0, 26, 40);
    camera.lookAt(0, 26, 0);
    camera.updateMatrixWorld(true);
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    batch.updateCulling(camera);
    expect(batch.visibleChunkCount).toBe(1);
    expect(batch.meshes[0].getVisibleAt(0)).toBe(true);
  });

  it("reports nothing visible while the actors are switched off", () => {
    const { batch, camera } = twoChunkBatch();
    batch.updateCulling(look(camera, new Vector3(0, 0, 0)));
    batch.setVisible(false);
    expect(batch.visibleChunkCount).toBe(0);
    batch.setVisible(true);
    expect(batch.visibleChunkCount).toBe(1);
  });
});
