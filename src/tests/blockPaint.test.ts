import { beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssetMap, PartUGCBase, TextureLibraryIndex } from "../api/contracts";
import { buildAssetLookup, type AssetLookup, type AssetPart } from "../api/loadAssetMap";
import { blockBaseColors, blockMaterialSurfaces, partBaseColor, representativePart } from "../tools/imageMap/blockBase";
import { defaultAutoBlockItemIds, defaultSurfaceFor, recommendedItemIds } from "../tools/imageMap/paintBlocks";
import { applyPaint, linearToSrgbByte, srgbByteToLinear, type PaintBlockSurface, type Rgb } from "../tools/imageMap/paintFormula";
import { usePaintBlockStore } from "../state/paintBlockStore";
import {
  UGCA_COLOR_OFFSET,
  UGCA_FLAG_HAS_COLOR,
  UGCA_HEADER_SIZE,
  UGCA_RECORD_STRIDE,
} from "../data/ActorRecordReader";
import { instanceColor } from "../workers/decodeActors";

const STRUCTURAL = "/Game/T_Envi_UGC_NoEntry_01a_D.T_Envi_UGC_NoEntry_01a_D";
const SNOW = "/Game/T_Envi_BXJUCG_snow_01a_D.T_Envi_BXJUCG_snow_01a_D";
const ORM = "/Game/T_Test_ORM.T_Test_ORM";
const GENERATED = resolve(dirname(fileURLToPath(import.meta.url)), "../../generated");
const AVERAGES = new Map<string, Rgb>([
  [STRUCTURAL, [111, 111, 107]],
  [SNOW, [188, 195, 202]],
]);
const UGC: PartUGCBase = {
  dyeColor: [1, 1, 1], dyeMask: "orm-alpha", emissive: null, selectionColor: [0, 0, 0, 0],
};

function part(patch: Partial<AssetPart> = {}): AssetPart {
  return {
    assetKey: "block", mode: "opaque", opacity: 1, alphaTest: 0, twoSided: false,
    diffuse: STRUCTURAL, normal: "", orm: ORM, ormPacking: "ORM", tint: [1, 1, 1],
    unlit: false, characterSilhouette: false, uvTiling: [1, 1], uvPan: [0, 0],
    mask: "", maskChannel: "r", maskIntensity: 1, maskTiling: [1, 1],
    maskOffset: [0, 0], maskPan: [0, 0], maskClamp: [false, false],
    depthFade: 0, flame: null, water: null, rangeFade: null, animation: null,
    ugcBase: null, ...patch,
  };
}

function assets(parts: Map<number, AssetPart[]>): AssetLookup {
  return { partsByItemId: parts };
}

describe("representative cooked material samples", () => {
  it("retains glass as an optional rather than default generator candidate", () => {
    expect(recommendedItemIds()).toContain(63);
    expect(defaultAutoBlockItemIds()).not.toContain(63);
    expect(defaultSurfaceFor(121).mask).toBe(1);
  });

  it("reads the diffuse average rather than assuming a white base", () => {
    const bases = blockBaseColors(assets(new Map([[1, [part()]]])), AVERAGES);
    expect(bases.get(1)).toEqual([111, 111, 107]);
    expect(bases.get(1)).not.toEqual(defaultSurfaceFor(1).base);
  });

  it("selects the solid body instead of translucent decoration", () => {
    expect(representativePart([
      part({ mode: "translucent", diffuse: SNOW }), part(),
    ], AVERAGES)?.diffuse).toBe(STRUCTURAL);
  });

  it("skips missing texture averages", () => {
    const unknown = part({ diffuse: "/Game/T_Unbaked.T_Unbaked" });
    expect(representativePart([unknown, part({ mode: "masked", diffuse: SNOW })], AVERAGES)?.diffuse).toBe(SNOW);
    expect(blockBaseColors(assets(new Map([[9, [unknown]]])), AVERAGES).size).toBe(0);
    expect(blockMaterialSurfaces(null, AVERAGES).size).toBe(0);
    expect(blockMaterialSurfaces(assets(new Map([[1, [part()]]])), null).size).toBe(0);
  });

  it("applies an ordinary part tint in linear rather than display space", () => {
    expect(partBaseColor(part({ tint: [1, 0.5, 0] }), [128, 128, 128])).toEqual([
      128, Math.round(linearToSrgbByte(srgbByteToLinear(128) * 0.5)), 0,
    ]);
  });

  it("uses ORM alpha and material Diffuse_Color without baking them into the base", () => {
    const surfaces = blockMaterialSurfaces(assets(new Map([[1, [part({
      ugcBase: { ...UGC, dyeColor: [0.5, 1, 2] },
    })]]])), AVERAGES, new Map([[ORM, 0.25]]));
    expect(surfaces.get(1)).toEqual({
      base: [111, 111, 107], mask: 0.25, tint: [0.5, 1, 2], emissive: [0, 0, 0],
    });
  });

  it("computes alpha-emissive independently from the actor dye", () => {
    const surfaces = blockMaterialSurfaces(assets(new Map([[121, [part({
      diffuse: SNOW,
      ugcBase: { ...UGC, emissive: { color: [1, 1, 1, 1], intensity: 0.3 } },
    })]]])), AVERAGES, new Map([[ORM, 1], [SNOW, 0.5]]));
    const surface = surfaces.get(121)!;
    expect(surface.mask).toBe(1);
    surface.emissive!.forEach((value, channel) => {
      expect(value).toBeCloseTo(srgbByteToLinear(surface.base[channel]) * 0.15, 10);
    });
    expect(applyPaint(surface, [0, 0, 0])).toEqual(applyPaint(surface, [-1e6, -1e6, -1e6]));
  });

  it("preserves selection emission without alpha-emissive enabled", () => {
    const surface = blockMaterialSurfaces(assets(new Map([[1, [part({
      ugcBase: { ...UGC, selectionColor: [2, 0.5, 0.25, 0.5] },
    })]]])), AVERAGES).get(1)!;
    expect(surface.emissive).toEqual([1, 0.25, 0.125]);
  });

  it("previews neutral and red raw dyes on the actual diffuse", () => {
    const surface: PaintBlockSurface = { base: [111, 111, 107], mask: 1 };
    expect(applyPaint(surface, [1, 0, 0]).map(Math.round)).toEqual([111, 0, 0]);
    expect(applyPaint(surface, [1, 1, 1]).map(Math.round)).toEqual([111, 111, 107]);
    expect(applyPaint(surface, [1e6, 1e6, 1e6]).map(Math.round)).toEqual([255, 255, 255]);
  });

  it("joins the actual published assets and texture samples", (context) => {
    const assetPath = resolve(GENERATED, "assets-v1.json");
    const texturePath = resolve(GENERATED, "texture-v1/index.json");
    if (!existsSync(assetPath) || !existsSync(texturePath)) {
      context.skip();
      return;
    }
    const assetMap = JSON.parse(readFileSync(assetPath, "utf8")) as AssetMap;
    const index = JSON.parse(readFileSync(texturePath, "utf8")) as TextureLibraryIndex;
    const averages = new Map<string, Rgb>(
      index.textures.filter((entry) => entry.average).map((entry) => [entry.path, entry.average!.slice(0, 3) as Rgb]),
    );
    const alpha = new Map(index.textures.filter((entry) => entry.average)
      .map((entry) => [entry.path, entry.average![3] / 255]));
    const lookup = buildAssetLookup(assetMap);
    const bases = blockBaseColors(lookup, averages);
    expect(bases.get(1)).toEqual([111, 111, 107]);
    expect(bases.get(121)).toEqual([188, 195, 202]);
    expect(bases.size).toBeGreaterThan(100);
    const snow = blockMaterialSurfaces(lookup, averages, alpha).get(121)!;
    expect(snow.mask).toBe(1);
    expect(snow.emissive!.every((value) => value > 0)).toBe(true);
  });
});

describe("paint sample overrides", () => {
  beforeEach(() => {
    usePaintBlockStore.setState({ overrides: {}, baseColors: {}, materialSurfaces: {} });
  });

  it("uses fallback samples only until cooked samples arrive", () => {
    expect(usePaintBlockStore.getState().surfaceFor(1).base).toEqual([255, 255, 255]);
    expect(usePaintBlockStore.getState().baseSource(1)).toBe("assumed");
    usePaintBlockStore.getState().setBaseColors(new Map([[1, [111, 111, 107] as Rgb]]));
    expect(usePaintBlockStore.getState().surfaceFor(1).base).toEqual([111, 111, 107]);
    expect(usePaintBlockStore.getState().baseSource(1)).toBe("game");
  });

  it("keeps the cooked mask, tint and independent emission together", () => {
    const sample: PaintBlockSurface = {
      base: [188, 195, 202], mask: 1, tint: [0.5, 1, 2], emissive: [0.1, 0.2, 0.3],
    };
    usePaintBlockStore.getState().setMaterialSurfaces(new Map([[121, sample]]));
    expect(usePaintBlockStore.getState().surfaceFor(121)).toEqual(sample);
    expect(usePaintBlockStore.getState().baseSource(121)).toBe("game");
  });

  it("removes an override that returns to the cooked material values", () => {
    const state = usePaintBlockStore.getState();
    const sample: PaintBlockSurface = { base: [111, 111, 107], mask: 0.25, tint: [1, 1, 1], emissive: [0.1, 0, 0] };
    state.setMaterialSurfaces(new Map([[1, sample]]));
    state.setSurface(1, { ...sample, base: [200, 0, 0] });
    expect(usePaintBlockStore.getState().baseSource(1)).toBe("override");
    state.setSurface(1, sample);
    expect(usePaintBlockStore.getState().overrides[1]).toBeUndefined();
    expect(usePaintBlockStore.getState().baseSource(1)).toBe("game");
  });
});

function record(itemId: number, color: Rgb): { view: DataView; offset: number } {
  const view = new DataView(new ArrayBuffer(UGCA_HEADER_SIZE + UGCA_RECORD_STRIDE));
  const offset = UGCA_HEADER_SIZE;
  view.setUint16(offset + 4, itemId, true);
  view.setUint8(offset + 7, UGCA_FLAG_HAS_COLOR);
  color.forEach((value, index) => view.setFloat32(offset + UGCA_COLOR_OFFSET + index * 4, value, true));
  return { view, offset };
}

describe("instance material input", () => {
  const paintable = new Set([1, 121]);

  it("passes the raw float32 dye without mask mixing or early saturation", () => {
    for (const color of [[0, 0, 0], [1, 1, 1], [-3, 1.5, 1e6], [0.1234567, 100, 0.25]] as Rgb[]) {
      for (const itemId of [1, 121]) {
        const { view, offset } = record(itemId, color);
        expect(instanceColor(view, offset, itemId, paintable)).toEqual(color.map(Math.fround));
      }
    }
  });

  it("leaves nonpaintable and unpainted actors neutral", () => {
    const { view, offset } = record(7, [-1, 2, 1e6]);
    expect(instanceColor(view, offset, 7, paintable)).toEqual([1, 1, 1]);
    view.setUint8(offset + 7, 0);
    expect(instanceColor(view, offset, 1, paintable)).toEqual([1, 1, 1]);
  });
});
