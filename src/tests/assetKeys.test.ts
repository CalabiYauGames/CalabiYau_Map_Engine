import { describe, expect, it } from "vitest";
import type { AssetMap, AssetMapEntry, MeshPlacement } from "../api/contracts";
import { buildAssetLookup, compressHighlight, PLACEHOLDER_ASSET_KEY, type AssetPart } from "../api/loadAssetMap";

function part(assetKey: string, blendMode = "BLEND_Opaque", diffuse = "", overrides: Partial<MeshPlacement> = {}): MeshPlacement {
  return {
    assetKey,
    component: "AtomComponent",
    mesh: "/Game/SM.SM",
    meshKind: "static",
    section: -1,
    material: "/Game/MI.MI",
    blendMode,
    opacity: blendMode === "BLEND_Opaque" ? 1 : 0.2,
    twoSided: false,
    opacityMaskClipValue: 0.3333,
    diffuse: diffuse,
    normal: "",
    orm: "",
    ormPacking: "ORM",
    tint: [1, 1, 1, 1],
    unlit: false,
    ugcBase: null,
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
    source: "",
    animation: null,
    location: [0, 0, 0],
    rotation: [0, 0, 0],
    scale: [1, 1, 1],
    ...overrides,
  };
}

/** The surface `part` above resolves to, with the differences spelled out. */
function surface(assetKey: string, overrides: Partial<AssetPart> = {}): AssetPart {
  return {
    assetKey,
    // Carried through from the placement, which is what tells 防御塔's
    // attack-range ring from its body when one of them scales.
    component: "AtomComponent",
    blocksPlacement: true,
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
    ugcBase: null,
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

function entry(id: number, parts: MeshPlacement[], incomplete = ""): AssetMapEntry {
  return { id, name: `item${id}`, blueprint: `/Game/BP${id}.BP${id}`, inheritedFrom: "", incomplete, parts, unresolved: "" };
}

function map(items: AssetMapEntry[]): AssetMap {
  return {
    schemaVersion: 10,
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
  it("rejects an older artifact even when called without the HTTP loader", () => {
    const old = { ...map([]), schemaVersion: 9 } as unknown as AssetMap;
    expect(() => buildAssetLookup(old)).toThrow("schemaVersion 10");
  });

  it("preserves verified UGC shader metadata without clamping HDR emission", () => {
    const ugcBase = {
      dyeColor: [1, 0.5, 2] as [number, number, number],
      dyeMask: "orm-alpha" as const,
      emissive: { color: [4, 2, 1, 1] as [number, number, number, number], intensity: 10 },
      selectionColor: [0, 0, 0, 0] as [number, number, number, number],
    };
    const lookup = buildAssetLookup(map([entry(121, [part("snow", "BLEND_Opaque", "", { ugcBase })])]));
    expect(lookup.partsByItemId.get(121)?.[0].ugcBase).toEqual(ugcBase);
  });

  it("rejects absent or malformed UGC metadata in the new artifact contract", () => {
    const absent = { ...part("snow"), ugcBase: undefined } as unknown as MeshPlacement;
    expect(() => buildAssetLookup(map([entry(121, [absent])]))).toThrow("M_UGCBase");
    const invalid = {
      ...part("snow"),
      ugcBase: { dyeColor: [1, 1, 1], dyeMask: "diffuse-red", emissive: null, selectionColor: [0, 0, 0, 0] },
    } as unknown as MeshPlacement;
    expect(() => buildAssetLookup(map([entry(121, [invalid])]))).toThrow("M_UGCBase");
  });

  it("indexes an item's parts by ItemID", () => {
    const lookup = buildAssetLookup(map([entry(4, [part("a")]), entry(7, [part("b")])]));
    expect(lookup.partsByItemId.get(4)).toEqual([surface("a")]);
    expect(lookup.partsByItemId.get(7)).toEqual([surface("b")]);
  });

  it("keeps a prefab's parts separate so each can blend its own way", () => {
    // A damage zone pairs an additive trigger volume with a translucent emitter.
    const parts = [part("trigger", "BLEND_Additive"), part("emitter", "BLEND_Translucent")];
    expect(buildAssetLookup(map([entry(10, parts)])).partsByItemId.get(10)).toEqual([
      surface("trigger", { mode: "additive", opacity: 0.2 }),
      surface("emitter", { mode: "translucent", opacity: 0.2 }),
    ]);
  });

  it("maps every Unreal blend mode the viewer can draw", () => {
    const parts = [
      part("solid"),
      part("glass", "BLEND_Translucent"),
      part("cut", "BLEND_Masked"),
      part("glow", "BLEND_Additive"),
      part("composited", "BLEND_AlphaComposite"),
    ];
    expect(buildAssetLookup(map([entry(1, parts)])).partsByItemId.get(1)?.map((surface) => surface.mode)).toEqual([
      "opaque",
      "translucent",
      "masked",
      "additive",
      "translucent",
    ]);
  });

  it("draws a blend mode it does not know as a solid surface", () => {
    // Being visibly wrong beats silently disappearing.
    const lookup = buildAssetLookup(map([entry(2, [part("odd", "BLEND_Modulate")])]));
    expect(lookup.partsByItemId.get(2)?.[0].mode).toBe("opaque");
  });

  it("alpha-tests only the masked parts, at the material's own clip value", () => {
    // Foliage cuts its silhouette out of the diffuse's alpha; a solid surface
    // that alpha-tested would drop pixels the game keeps.
    const parts = [part("leaf", "BLEND_Masked", "", { opacityMaskClipValue: 0.75 }), part("wall")];
    expect(buildAssetLookup(map([entry(3, parts)])).partsByItemId.get(3)?.map((surface) => surface.alphaTest)).toEqual([0.75, 0]);
  });

  it("carries each material's own opacity and two-sidedness", () => {
    const parts = [part("air", "BLEND_Translucent", "", { opacity: 0.2, twoSided: true })];
    expect(buildAssetLookup(map([entry(11, parts)])).partsByItemId.get(11)).toEqual([
      surface("air", { mode: "translucent", opacity: 0.2, twoSided: true }),
    ]);
  });

  it("falls back to Unreal's defaults when the artifact predates those fields", () => {
    const stale = { ...part("leaf", "BLEND_Masked"), twoSided: undefined, opacityMaskClipValue: undefined } as unknown as MeshPlacement;
    expect(buildAssetLookup(map([entry(5, [stale])])).partsByItemId.get(5)).toEqual([
      surface("leaf", { mode: "masked", opacity: 0.2, alphaTest: 0.3333 }),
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
    expect(lookup.partsByItemId.get(9)).toEqual([surface("real")]);
  });

  it("tolerates an item whose parts array is missing", () => {
    const broken = { ...entry(3, []), parts: undefined } as unknown as AssetMapEntry;
    expect(buildAssetLookup(map([broken])).partsByItemId.get(3)).toEqual([]);
  });

  it("carries the diffuse each part samples", () => {
    const lookup = buildAssetLookup(map([entry(4, [part("a", "BLEND_Opaque", "/Game/T.T")])]));
    expect(lookup.partsByItemId.get(4)).toEqual([surface("a", { diffuse: "/Game/T.T" })]);
  });

  it("lets placement rays pass through fan, springboard, and flight-ring effects", () => {
    const particleEffect = (assetKey: string): MeshPlacement => part(assetKey, "BLEND_Additive", "", {
      component: "ParticleSystem_GEN_VARIABLE/emitter",
      mesh: "/Game/PaperMan/Effects/Meshes/Common/SM_Plane_1M.SM_Plane_1M",
      source: "/Game/PaperMan/PMUGC/Art/FX/PS_FengJi.PS_FengJi",
    });
    const lookup = buildAssetLookup(map([
      // 吹风机、竖向风机、斜面风机 and 跳跳板 all publish their long
      // visual trails as particle placements.
      ...[17, 53, 54, 55].map((id) => entry(id, [particleEffect(`particle-${id}`)])),
      // 新飘飞环 is the awkward variant: its effect meshes are ordinary
      // Blueprint components, so `source` is empty and the Effects tree is the
      // remaining authored signal.
      entry(134, [part("new-flight-ring", "BLEND_Masked", "", {
        component: "ring_GEN_VARIABLE",
        mesh: "/Game/PaperMan/Effects/Meshes/SM_UGC_flyring_LK_001.SM_UGC_flyring_LK_001",
      })]),
      // The original 飘飞环 says `无碰撞` in the real item catalog, but its
      // only baked part looks like an ordinary opaque SceneAssets mesh.
      entry(86, [part("old-flight-ring", "BLEND_Opaque", "", {
        component: "PrefabSMComponent",
        mesh: "/Game/PaperMan/PMUGC/Art/SceneAssets/Meshes/Function/Akns/S_Envi_AknsUGC_Portals_01a.S_Envi_AknsUGC_Portals_01a",
      })]),
      entry(9999, [part("ordinary-body", "BLEND_Opaque", "", {
        component: "PrefabSMComponent",
        mesh: "/Game/PaperMan/PMUGC/Art/SceneAssets/Meshes/Body.Body",
      })]),
    ]));

    for (const id of [17, 53, 54, 55, 86, 134]) {
      expect(lookup.partsByItemId.get(id)?.[0].blocksPlacement).toBe(false);
    }
    expect(lookup.partsByItemId.get(9999)?.[0].blocksPlacement).toBe(true);
  });

  it("marks only the two character meshes that are authored as team-colour silhouettes", () => {
    const defendMesh = "/Game/PaperMan/Effects/Meshes/MS_KokonaShiki_S206.MS_KokonaShiki_S206";
    const attackMesh = "/Game/PaperMan/Effects/Meshes/SM_Kanami_WZ_001.SM_Kanami_WZ_001";
    const sharedAttackDiffuse = "/Game/PaperMan/Environment/Textures/Maps/Envi_PMUGC/T_Envi_UGC_Attack_01a_D.T_Envi_UGC_Attack_01a_D";
    const zombieMesh = "/Game/PaperMan/PMUGC/Art/SceneAssets/Meshes/Mosa/ZombieNear.ZombieNear";
    const lookup = buildAssetLookup(map([
      entry(13, [part("defend", "BLEND_Translucent", "/Game/T_Defend.T_Defend", { mesh: defendMesh })]),
      entry(14, [part("attack", "BLEND_Translucent", sharedAttackDiffuse, { mesh: attackMesh })]),
      entry(93, [part("chase-respawn", "BLEND_Translucent", sharedAttackDiffuse, { mesh: attackMesh })]),
      entry(154, [part("parkour-respawn", "BLEND_Translucent", sharedAttackDiffuse, { mesh: attackMesh })]),
      entry(141, [part("zombie", "BLEND_Translucent", sharedAttackDiffuse, { mesh: zombieMesh })]),
    ]));

    expect(lookup.partsByItemId.get(13)?.[0].characterSilhouette).toBe(true);
    expect(lookup.partsByItemId.get(14)?.[0].characterSilhouette).toBe(true);
    expect(lookup.partsByItemId.get(93)?.[0].characterSilhouette).toBe(true);
    expect(lookup.partsByItemId.get(154)?.[0].characterSilhouette).toBe(true);
    expect(lookup.partsByItemId.get(141)?.[0].characterSilhouette).toBe(false);
  });

  it("skips entries without an integer ItemID", () => {
    const broken = { ...entry(0, [part("k")]), id: "x" } as unknown as AssetMapEntry;
    expect(buildAssetLookup(map([broken])).partsByItemId.size).toBe(0);
  });

  describe("colour and animation", () => {
    it("compresses an unlit part's colour into what a fixed exposure can show", () => {
      // The flying ring's trail is authored at (50, 28, 0) so that the game's
      // auto-exposure and bloom turn it into light. At fixed exposure the raw
      // value saturates its own texture into a white blob, so it is compressed
      // rather than clipped: still far above white, still the same orange.
      const glow = part("trail", "BLEND_Additive", "/Game/T.T", { unlit: true, tint: [50, 28.32, 0, 1] });
      const tint = buildAssetLookup(map([entry(134, [glow])])).partsByItemId.get(134)?.[0].tint ?? [0, 0, 0];
      expect(tint[0]).toBeCloseTo(1 + Math.log(50), 5);
      expect(tint[1] / tint[0]).toBeCloseTo(28.32 / 50, 5);
      expect(tint[2]).toBe(0);
    });

    it("keeps the ordering of two colours that both exceed white", () => {
      const brighter = compressHighlight([200, 200, 200]);
      const dimmer = compressHighlight([10, 10, 10]);
      expect(brighter[0]).toBeGreaterThan(dimmer[0]);
      expect(brighter[0]).toBeLessThan(8);
    });

    it("leaves a colour at or below white exactly as authored", () => {
      expect(compressHighlight([1, 0.5, 0.25])).toEqual([1, 0.5, 0.25]);
    });

    it("ignores a lit part's colour, which feeds a graph this viewer has not got", () => {
      // The glass sets its base colour to black, which is right for a surface
      // that is nearly all reflection and would erase the pane here.
      const glass = part("pane", "BLEND_Translucent", "/Game/T.T", { unlit: false, tint: [0, 0, 0, 1] });
      expect(buildAssetLookup(map([entry(63, [glass])])).partsByItemId.get(63)?.[0].tint).toEqual([1, 1, 1]);
    });

    it("folds an emitter's alpha into a translucent surface's opacity", () => {
      const beam = part("beam", "BLEND_Translucent", "", { unlit: true, opacity: 0.5, tint: [1, 1, 1, 0.3] });
      expect(buildAssetLookup(map([entry(15, [beam])])).partsByItemId.get(15)?.[0].opacity).toBeCloseTo(0.15);
    });

    it("carries the tiling and scroll speed the material animates its map with", () => {
      const flame = part("flame", "BLEND_Additive", "/Game/T.T", { unlit: true, uvTiling: [6, 3], uvPan: [0.12, 0.67] });
      const resolved = buildAssetLookup(map([entry(10, [flame])])).partsByItemId.get(10)?.[0];
      expect(resolved?.uvTiling).toEqual([6, 3]);
      expect(resolved?.uvPan).toEqual([0.12, 0.67]);
    });

    it("falls back to a still, white, lit surface when the artifact predates those fields", () => {
      const stale = { ...part("wall"), tint: undefined, unlit: undefined, uvTiling: undefined, uvPan: undefined } as unknown as MeshPlacement;
      expect(buildAssetLookup(map([entry(1, [stale])])).partsByItemId.get(1)).toEqual([surface("wall")]);
    });
  });
});
