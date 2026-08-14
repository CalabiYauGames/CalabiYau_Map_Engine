// @vitest-environment node
import { describe, expect, it } from "vitest";
import { Box3, BoxGeometry, Matrix4, Scene, Vector3 } from "three";
import type { ItemCatalogEntry } from "../api/contracts";
import type { AssetPart } from "../api/loadAssetMap";
import { ActorBatch } from "../scene/actors/ActorBatch";
import type { DecodedChunk } from "../workers/sceneDecoder.types";
import { partScaleOf, partScaleResolver, partScaleRuleOf, partScales } from "../scene/actors/partScale";

/** 防御塔 as the catalog publishes it, trimmed to what this reads. */
const TURRET = {
  id: 199,
  name: "防御塔",
  customProperty: [6, 7, 8, 10, 11, 28, 29],
  customDefaults: [15000, 1, 1000, 3, 3, 0, 0],
  paramScale: {
    attribute: "TurretAttackRange",
    attributeId: 8,
    ratio: 0.001,
    components: ["CyUGCTransformScene_GEN_VARIABLE", "ParticleSystem_GEN_VARIABLE"],
  },
} as unknown as ItemCatalogEntry;

const BRICK = { id: 1, customProperty: [], paramScale: null } as unknown as ItemCatalogEntry;

describe("the part an item's own parameter sizes", () => {
  /**
   * The number that makes the whole thing line up: the sphere is baked at a
   * radius of ten scene metres, the default stored range is 1000, and the ratio
   * is 0.001 -- so an unconfigured tower draws its ring at exactly 1.
   */
  it("finds the slot the attribute occupies in the record", () => {
    const rule = partScaleRuleOf(TURRET);
    expect(rule).toEqual({ slot: 2, ratio: 0.001, components: TURRET.paramScale!.components });
    expect(partScaleOf(rule!, TURRET.customDefaults)).toBe(1);
    // 攻击范围 6 is stored as 6000, so the ring is six times the baked ten metres.
    expect(partScaleOf(rule!, [15000, 1, 6000, 3, 3, 0, 0])).toBe(6);
  });

  it("has nothing to say about an item that scales nothing", () => {
    expect(partScaleRuleOf(BRICK)).toBeNull();
    expect(partScaleRuleOf(undefined)).toBeNull();
  });

  it("refuses a rule whose attribute the item does not expose", () => {
    // A Blueprint naming an attribute that is not in `CustomProperty` has no
    // slot to read; one honest constant beats a value from the wrong slot.
    const wrong = { ...TURRET, paramScale: { ...TURRET.paramScale!, attributeId: 99 } } as ItemCatalogEntry;
    expect(partScaleRuleOf(wrong)).toBeNull();
  });

  it("matches the scaling component and its emitters, and nothing else", () => {
    const rule = partScaleRuleOf(TURRET)!;
    expect(partScales(rule, "ParticleSystem_GEN_VARIABLE")).toBe(true);
    expect(partScales(rule, "ParticleSystem_GEN_VARIABLE/ball_ground")).toBe(true);
    expect(partScales(rule, "ParticleSystem_GEN_VARIABLE/ball_glow")).toBe(true);
    // The tower body hangs off the native root, so it keeps its size.
    expect(partScales(rule, "PrefabSMComponent")).toBe(false);
    // A different component that merely starts the same way is not below it.
    expect(partScales(rule, "ParticleSystem_GEN_VARIABLE_2")).toBe(false);
    expect(partScales(rule, undefined)).toBe(false);
  });

  it("falls back to one when the actor carries no parameters", () => {
    const rule = partScaleRuleOf(TURRET)!;
    // A record written before the panel existed, or by a tool that stopped at
    // the dye: drawn the size the game gives an unconfigured tower.
    expect(partScaleOf(rule, undefined)).toBe(1);
    expect(partScaleOf(rule, [])).toBe(1);
    expect(partScaleOf(rule, [15000, 1, Number.NaN, 3, 3, 0, 0])).toBe(1);
    // And never inside out: a zero would collapse the ring to a point.
    expect(partScaleOf(rule, [15000, 1, 0, 3, 3, 0, 0])).toBe(1);
    expect(partScaleOf(rule, [15000, 1, -4000, 3, 3, 0, 0])).toBe(1);
  });
});

describe("the resolver the batch calls", () => {
  const catalog = new Map<number, ItemCatalogEntry>([[199, TURRET], [1, BRICK]]);
  const params = new Map<number, number[]>([[7, [15000, 1, 4000, 3, 3, 0, 0]]]);

  it("scales only the parts of the actors that ask for it", () => {
    const resolve = partScaleResolver(catalog, (record) => params.get(record))!;
    expect(resolve(199, 7, "ParticleSystem_GEN_VARIABLE/ball_ground")).toBe(4);
    expect(resolve(199, 7, "PrefabSMComponent")).toBe(1);
    // An actor of the same item whose parameters are not on the manifest.
    expect(resolve(199, 8, "ParticleSystem_GEN_VARIABLE/ball_ground")).toBe(1);
    expect(resolve(1, 7, "AtomComponent")).toBe(1);
  });

  /** Which is what keeps the batch's inner loop as it was for every other map. */
  it("is null when nothing in the catalog scales", () => {
    expect(partScaleResolver(new Map([[1, BRICK]]), () => undefined)).toBeNull();
    expect(partScaleResolver(null, () => undefined)).toBeNull();
  });
});

/**
 * And the same thing through the batch, which is where it has to land.
 *
 * The ring and the body are two parts of one actor sharing one matrix, so the
 * check that matters is that exactly one of them comes out bigger.
 */
const surfaceFor = (assetKey: string, component: string): AssetPart => ({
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
});

/** One tower at the origin. */
function towerChunkAt(record: number): DecodedChunk {
  return {
    key: "0:0:0",
    matrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    colors: new Float32Array([1, 1, 1]),
    recordIndexes: new Uint32Array([record]),
    itemIds: new Uint16Array([199]),
    bounds: [-1, 0, -1, 1, 1, 1],
  };
}

describe("the batch that draws it", () => {
  const RING = "ring";
  const BODY = "body";

  function build(params: number[] | undefined): ActorBatch {
    const batch = new ActorBatch(new Scene());
    batch.build(
      [towerChunkAt(7)],
      new Map([[199, [surfaceFor(BODY, "PrefabSMComponent"), surfaceFor(RING, "ParticleSystem_GEN_VARIABLE/ball_ground")]]]),
      new Map([
        [BODY, new BoxGeometry(1, 1, 1)],
        // Ten metres across, as the baked range sphere is.
        [RING, new BoxGeometry(20, 20, 20)],
      ]),
      new Map(),
      null,
      partScaleResolver(new Map([[199, TURRET]]), () => params),
    );
    return batch;
  }

  /**
   * The uniform scale the batch gave the instance drawing `size` metres.
   *
   * Told apart by the geometry each instance was handed, which is what
   * `localBoundsAt` reports -- the two parts share a layer, so the instance id
   * alone says nothing about which part it is.
   */
  const scaleOf = (batch: ActorBatch, size: number): number => {
    const matrix = new Matrix4();
    for (const mesh of batch.meshes) {
      for (let instance = 0; instance < 2; instance += 1) {
        const local = batch.localBoundsAt(mesh, instance);
        if (!local || Math.abs(local.max.x - local.min.x - size) > 1e-6) continue;
        batch.matrixAt(mesh, instance, matrix);
        return new Vector3().setFromMatrixScale(matrix).x;
      }
    }
    throw new Error(`no instance drew a ${size}m part`);
  };

  it("draws the ring at the range and leaves the tower alone", () => {
    // 攻击范围 4 -> stored 4000 -> four times the baked ten metres.
    const batch = build([15000, 1, 4000, 3, 3, 0, 0]);
    expect(scaleOf(batch, 20)).toBeCloseTo(4, 6);
    expect(scaleOf(batch, 1)).toBeCloseTo(1, 6);
    batch.dispose();
  });

  it("draws it at the baked size when the actor says nothing", () => {
    const batch = build(undefined);
    expect(scaleOf(batch, 20)).toBeCloseTo(1, 6);
    batch.dispose();
  });

  /** Or a tower whose ring reaches sixty metres is culled by a ten-metre box. */
  it("measures the chunk from the scaled ring", () => {
    const wide = build([15000, 1, 6000, 3, 3, 0, 0]);
    const narrow = build([15000, 1, 1000, 3, 3, 0, 0]);
    const reach = (batch: ActorBatch): number => {
      const box = new Box3();
      batch.worldBoundsOf(7, box);
      return box.max.x;
    };
    expect(reach(wide)).toBeGreaterThan(reach(narrow) * 5);
    wide.dispose();
    narrow.dispose();
  });
});

/**
 * A readout is not geometry, so a click has to reach through it.
 *
 * The ball a tower set to sixty metres wears covers every cell a builder would
 * want to point at, and the place tool takes the first thing the ray hits --
 * so without this you cannot put a block down anywhere near your own tower.
 */
describe("picking past the range ring", () => {
  it("leaves the range readout out of the pickable meshes and nothing else", () => {
    const batch = new ActorBatch(new Scene());
    const readout: AssetPart = {
      ...surfaceFor("ring", "ParticleSystem_GEN_VARIABLE/ball_ground"),
      mode: "translucent",
      unlit: true,
      twoSided: true,
      opacity: 0.22,
      rangeFade: [10, 28],
    };
    batch.build(
      [towerChunkAt(7)],
      new Map([[199, [surfaceFor("body", "PrefabSMComponent"), readout]]]),
      new Map([["body", new BoxGeometry(1, 1, 1)], ["ring", new BoxGeometry(20, 20, 20)]]),
    );
    // Two layers, because `surfaceKey` separates a faded readout from anything
    // else -- which is exactly what makes one droppable.
    expect(batch.meshes).toHaveLength(2);
    expect(batch.pickableMeshes).toHaveLength(1);
    expect(batch.pickableMeshes.every((mesh) => batch.meshes.includes(mesh))).toBe(true);
    batch.dispose();
    expect(batch.pickableMeshes).toEqual([]);
  });

  it("keeps every ordinary surface pickable", () => {
    const batch = new ActorBatch(new Scene());
    batch.build(
      [towerChunkAt(7)],
      new Map([[199, [surfaceFor("body", "PrefabSMComponent")]]]),
      new Map([["body", new BoxGeometry(1, 1, 1)]]),
    );
    expect(batch.pickableMeshes).toEqual(batch.meshes);
    batch.dispose();
  });
});
