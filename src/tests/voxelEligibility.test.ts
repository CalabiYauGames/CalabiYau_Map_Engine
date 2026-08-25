// @vitest-environment node
import { BoxGeometry, Float32BufferAttribute, type BufferGeometry } from "three";
import { describe, expect, it } from "vitest";
import type { ItemCatalogEntry } from "../api/contracts";
import type { AssetLookup, AssetPart } from "../api/loadAssetMap";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { MeshLibrary } from "../api/loadMeshLibrary";
import {
  buildVoxelEligibleItemIds,
  CANONICAL_VOXEL_UV_BASIS,
  hasCanonicalVoxelSurfaceMapping,
  isAxisAlignedUnitVoxelGeometry,
} from "../scene/voxels/voxelEligibility";

function cube(): BufferGeometry {
  return new BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
}

function canonicalItem1Cube(): BufferGeometry {
  const geometry = cube();
  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  const uv = geometry.getAttribute("uv");
  for (let vertex = 0; vertex < position.count; vertex += 1) {
    const x = position.getX(vertex);
    const y = position.getY(vertex);
    const z = position.getZ(vertex);
    const nx = normal.getX(vertex);
    const ny = normal.getY(vertex);
    const nz = normal.getZ(vertex);
    let mapped: [number, number];
    if (nx < -0.5) mapped = [z + 0.5, 1 - y];
    else if (nx > 0.5) mapped = [0.5 - z, 1 - y];
    else if (ny < -0.5) mapped = [0.5 - x, z + 0.5];
    else if (ny > 0.5) mapped = [0.5 - x, 0.5 - z];
    else if (nz < -0.5) mapped = [0.5 - x, 1 - y];
    else mapped = [x + 0.5, 1 - y];
    // Item 1's half-float source contains this exact value at several UV-one
    // corners; accepting one source ULP is required to retain the stress cube.
    uv.setXY(vertex, ...mapped.map((value) => value === 1 ? 1 - (1 / 2048) : value) as [number, number]);
  }
  return geometry;
}

function rotateTopFaceUv(geometry: BufferGeometry): void {
  const normal = geometry.getAttribute("normal");
  const uv = geometry.getAttribute("uv");
  for (let vertex = 0; vertex < normal.count; vertex += 1) {
    if (normal.getY(vertex) <= 0.5) continue;
    const u = uv.getX(vertex);
    uv.setXY(vertex, uv.getY(vertex), u);
  }
}

function part(assetKey: string, overrides: Partial<AssetPart> = {}): AssetPart {
  return {
    assetKey,
    mode: "opaque",
    opacity: 1,
    alphaTest: 0,
    twoSided: false,
    diffuse: "texture/base",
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
    ...overrides,
  };
}

function item(id: number, overrides: Partial<ItemCatalogEntry> = {}): ItemCatalogEntry {
  return {
    id,
    transformMode: 1,
    paramScale: null,
    ...overrides,
  } as ItemCatalogEntry;
}

function itemLookup(entries: readonly ItemCatalogEntry[]): ItemLookup {
  return {
    byId: new Map(entries.map((entry) => [entry.id, entry])),
    paintableItemIds: [],
    itemParams: {},
    attributeById: new Map(),
  };
}

describe("voxel eligibility", () => {
  it("proves a complete bottom-pivot unit cube rather than trusting bounds", () => {
    const valid = cube();
    const incomplete = cube();
    const index = incomplete.getIndex()!;
    index.setX(3, index.getX(0));
    index.setX(4, index.getX(1));
    index.setX(5, index.getX(2));
    const slope = new BoxGeometry(1, 1, 1).rotateZ(Math.PI / 4).translate(0, 0.5, 0);

    expect(isAxisAlignedUnitVoxelGeometry(valid)).toBe(true);
    expect(isAxisAlignedUnitVoxelGeometry(incomplete)).toBe(false);
    expect(isAxisAlignedUnitVoxelGeometry(slope)).toBe(false);
    expect(isAxisAlignedUnitVoxelGeometry(new BoxGeometry(2, 1, 1).translate(0, 0.5, 0))).toBe(false);

    valid.dispose();
    incomplete.dispose();
    slope.dispose();
  });

  it("requires Item 1's exact six-face UV basis and flat outward normals", () => {
    expect(CANONICAL_VOXEL_UV_BASIS).toEqual([
      { u: "+Z", v: "-Y" },
      { u: "-Z", v: "-Y" },
      { u: "-X", v: "+Z" },
      { u: "-X", v: "-Z" },
      { u: "-X", v: "-Y" },
      { u: "+X", v: "-Y" },
    ]);
    const valid = canonicalItem1Cube();
    const alternate = canonicalItem1Cube();
    rotateTopFaceUv(alternate);
    const malformed = canonicalItem1Cube();
    malformed.deleteAttribute("uv");
    const customNormal = canonicalItem1Cube();
    customNormal.getAttribute("normal").setXYZ(0, 0, Math.SQRT1_2, Math.SQRT1_2);
    const customTangent = canonicalItem1Cube();
    customTangent.setAttribute("tangent", new Float32BufferAttribute(customTangent.getAttribute("position").count * 4, 4));
    const stockBoxUv = cube();

    expect(hasCanonicalVoxelSurfaceMapping(valid)).toBe(true);
    expect(hasCanonicalVoxelSurfaceMapping(alternate)).toBe(false);
    expect(hasCanonicalVoxelSurfaceMapping(malformed)).toBe(false);
    expect(hasCanonicalVoxelSurfaceMapping(customNormal)).toBe(false);
    expect(hasCanonicalVoxelSurfaceMapping(customTangent)).toBe(false);
    expect(hasCanonicalVoxelSurfaceMapping(stockBoxUv)).toBe(false);

    for (const geometry of [valid, alternate, malformed, customNormal, customTangent, stockBoxUv]) geometry.dispose();
  });

  it("accepts only mode-1 single-part ordinary opaque unit boxes", () => {
    const geometries = new Map<string, BufferGeometry>([
      ["valid", canonicalItem1Cube()],
      ["slope", new BoxGeometry(1, 1, 1).rotateZ(Math.PI / 4).translate(0, 0.5, 0)],
      ["wide", new BoxGeometry(2, 1, 1).translate(0, 0.5, 0)],
      ["alternateUv", canonicalItem1Cube()],
    ]);
    rotateTopFaceUv(geometries.get("alternateUv")!);
    const assets: AssetLookup = {
      partsByItemId: new Map([
        [1, [part("valid")]],
        [2, [part("slope")]],
        [3, [part("valid", { mode: "translucent" })]],
        [4, [part("valid"), part("valid")]],
        [5, [part("wide")]],
        [6, [part("valid")]],
        [7, [part("valid", { unlit: true })]],
        [8, [part("valid")]],
        [9, [part("alternateUv")]],
        [10, [part("valid", { blocksPlacement: false })]],
      ]),
    };
    const meshes: MeshLibrary = { geometryByAssetKey: geometries, triangleCount: 36 };
    const items = itemLookup([
      item(1),
      item(2),
      item(3),
      item(4),
      item(5),
      item(6, { transformMode: 2 }),
      item(7),
      item(8, {
        paramScale: { attribute: "size", attributeId: 1, ratio: 1, components: ["mesh"] },
      }),
      item(9),
      item(10),
    ]);

    expect(buildVoxelEligibleItemIds(assets, meshes, items)).toEqual([1]);
    expect(buildVoxelEligibleItemIds(null, meshes, items)).toEqual([]);

    for (const geometry of geometries.values()) geometry.dispose();
  });
});
