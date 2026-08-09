import { describe, expect, it } from "vitest";
import type { AssetMap, AssetMapEntry, MeshPlacement } from "../api/contracts";
import { buildAssetLookup, PLACEHOLDER_ASSET_KEY } from "../api/loadAssetMap";

function part(assetKey: string, blendMode = "BLEND_Opaque", diffuse = ""): MeshPlacement {
  return {
    assetKey,
    component: "AtomComponent",
    mesh: "/Game/SM.SM",
    material: "/Game/MI.MI",
    blendMode,
    opacity: blendMode === "BLEND_Opaque" ? 1 : 0.2,
    diffuse: diffuse,
    location: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
  };
}

function entry(id: number, parts: MeshPlacement[], incomplete = ""): AssetMapEntry {
  return { id, name: `item${id}`, blueprint: `/Game/BP${id}.BP${id}`, inheritedFrom: "", incomplete, parts, unresolved: "" };
}

function map(items: AssetMapEntry[]): AssetMap {
  return {
    schemaVersion: 2,
    itemCount: items.length,
    assetCount: new Set(items.flatMap((item) => (item.parts ?? []).map((p) => p.assetKey))).size,
    translucentAssetKeys: [],
    meshCount: 0,
    meshes: [],
    exportDirectories: [],
    items,
  };
}

describe("asset lookup", () => {
  it("indexes an item's parts by ItemID", () => {
    const lookup = buildAssetLookup(map([entry(4, [part("a")]), entry(7, [part("b")])]));
    expect(lookup.partsByItemId.get(4)).toEqual([{ assetKey: "a", translucent: false, diffuse: "" }]);
    expect(lookup.partsByItemId.get(7)).toEqual([{ assetKey: "b", translucent: false, diffuse: "" }]);
  });

  it("keeps a prefab's parts separate so each can blend its own way", () => {
    // A damage zone pairs an additive trigger volume with a translucent emitter.
    const parts = [part("trigger", "BLEND_Additive"), part("emitter", "BLEND_Translucent")];
    expect(buildAssetLookup(map([entry(10, parts)])).partsByItemId.get(10)).toEqual([
      { assetKey: "trigger", translucent: true, diffuse: "" },
      { assetKey: "emitter", translucent: true, diffuse: "" },
    ]);
  });

  it("marks only non-opaque blend modes as translucent", () => {
    const parts = [part("solid"), part("glass", "BLEND_Translucent"), part("cut", "BLEND_Masked")];
    expect(buildAssetLookup(map([entry(1, parts)])).partsByItemId.get(1)).toEqual([
      { assetKey: "solid", translucent: false, diffuse: "" },
      { assetKey: "glass", translucent: true, diffuse: "" },
      { assetKey: "cut", translucent: false, diffuse: "" },
    ]);
  });

  it("gives an item the reader flagged as incomplete no parts at all", () => {
    // The control door's body is a skeletal mesh: drawing only its two lamps
    // would leave them floating where the door should be.
    const lookup = buildAssetLookup(map([entry(18, [], "body is a skeletal mesh (PrefabSKComponent)")]));
    expect(lookup.partsByItemId.get(18)).toEqual([]);
  });

  it("drops parts that carry no geometry key", () => {
    const lookup = buildAssetLookup(map([entry(9, [part(PLACEHOLDER_ASSET_KEY), part("real")])]));
    expect(lookup.partsByItemId.get(9)).toEqual([{ assetKey: "real", translucent: false, diffuse: "" }]);
  });

  it("tolerates an item whose parts array is missing", () => {
    const broken = { ...entry(3, []), parts: undefined } as unknown as AssetMapEntry;
    expect(buildAssetLookup(map([broken])).partsByItemId.get(3)).toEqual([]);
  });

  it("carries the diffuse each part samples", () => {
    const lookup = buildAssetLookup(map([entry(4, [part("a", "BLEND_Opaque", "/Game/T.T")])]));
    expect(lookup.partsByItemId.get(4)).toEqual([{ assetKey: "a", translucent: false, diffuse: "/Game/T.T" }]);
  });

  it("skips entries without an integer ItemID", () => {
    const broken = { ...entry(0, [part("k")]), id: "x" } as unknown as AssetMapEntry;
    expect(buildAssetLookup(map([broken])).partsByItemId.size).toBe(0);
  });
});
