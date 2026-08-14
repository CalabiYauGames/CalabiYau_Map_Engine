import { beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssetMap, TextureLibraryIndex } from "../api/contracts";
import { buildAssetLookup, type AssetLookup, type AssetPart } from "../api/loadAssetMap";
import { blockBaseColors, partBaseColor, representativePart } from "../tools/imageMap/blockBase";
import { defaultAutoBlockItemIds, defaultSurfaceFor, recommendedItemIds } from "../tools/imageMap/paintBlocks";
import { applyPaint, type Rgb } from "../tools/imageMap/paintFormula";import { partialDyeMasks, usePaintBlockStore } from "../state/paintBlockStore";
import {
  UGCA_COLOR_OFFSET,
  UGCA_FLAG_HAS_COLOR,
  UGCA_HEADER_SIZE,
  UGCA_RECORD_STRIDE,
} from "../data/ActorRecordReader";
import { instanceColor } from "../workers/decodeActors";

/**
 * Dyeing a block tints it; it does not replace its colour.
 *
 * Two halves of the same fact are pinned here: that the app knows what a block's
 * own colour is -- taken from the game's own textures rather than assumed to be
 * white -- and that a dye is applied over that colour, gated by how much of the
 * surface accepts it, everywhere the app draws or solves one.
 */

const STRUCTURAL = "/Game/T_Envi_UGC_NoEntry_01a_D.T_Envi_UGC_NoEntry_01a_D";
const SNOW = "/Game/T_Envi_BXJUCG_snow_01a_D.T_Envi_BXJUCG_snow_01a_D";
const GLOW = "/Game/T_Glow.T_Glow";
const GENERATED = resolve(dirname(fileURLToPath(import.meta.url)), "../../generated");

describe("automatic block defaults", () => {
  it("leaves glass available without selecting it by default", () => {
    expect(recommendedItemIds()).toContain(63);
    expect(defaultAutoBlockItemIds()).not.toContain(63);
  });
});

/** Real values, from `python -m tools.map_baker textures`. */
const AVERAGES = new Map<string, Rgb>([
  [STRUCTURAL, [111, 111, 107]],
  [SNOW, [188, 195, 202]],
  [GLOW, [128, 128, 128]],
]);

function part(patch: Partial<AssetPart> = {}): AssetPart {
  return {
    assetKey: "block",
    mode: "opaque",
    opacity: 1,
    alphaTest: 0,
    twoSided: false,
    diffuse: STRUCTURAL,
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
    ...patch,
  };
}

function assets(parts: Map<number, AssetPart[]>): AssetLookup {
  return { partsByItemId: parts };
}

describe("a block's own colour", () => {
  it("is the average of its diffuse, which is not white", () => {
    // The whole point: the structural block every map is built out of is a mid
    // grey. Solving a picture against white overshoots every pixel by that much.
    const bases = blockBaseColors(assets(new Map([[1, [part()]]])), AVERAGES);
    expect(bases.get(1)).toEqual([111, 111, 107]);
    expect(bases.get(1)).not.toEqual(defaultSurfaceFor(1).base);
  });

  it("comes from the solid part of a prefab, not its decoration", () => {
    // A checkpoint is a block with a translucent volume around it; the volume is
    // not what a builder means by the colour of the block.
    const parts = [part({ mode: "translucent", diffuse: SNOW }), part({ diffuse: STRUCTURAL })];
    expect(representativePart(parts, AVERAGES)?.diffuse).toBe(STRUCTURAL);
  });

  it("skips a part whose texture ships no average rather than defaulting it", () => {
    const parts = [part({ diffuse: "/Game/T_Unbaked.T_Unbaked" }), part({ mode: "masked", diffuse: SNOW })];
    expect(representativePart(parts, AVERAGES)?.diffuse).toBe(SNOW);
    expect(blockBaseColors(assets(new Map([[9, [part({ diffuse: "/Game/T_Unbaked.T_Unbaked" })]]])), AVERAGES).size).toBe(0);
  });

  it("puts an unlit part's colour parameter through, since that is its output", () => {
    expect(partBaseColor(part({ unlit: true, tint: [1, 0.5, 0] }), [128, 128, 128])).toEqual([128, 64, 0]);
    // A lit part's parameter is never a base colour; `loadAssetMap` leaves it white.
    expect(partBaseColor(part(), [128, 128, 128])).toEqual([128, 128, 128]);
  });

  it("is simply unknown without the baked libraries", () => {
    expect(blockBaseColors(null, AVERAGES).size).toBe(0);
    expect(blockBaseColors(assets(new Map([[1, [part()]]])), null).size).toBe(0);
  });

  it("is what the editor's preview swatch shows a dye landing on", () => {
    // Pick pure red on a structural block and the game does not show pure red;
    // it shows the block's own grey with everything but red taken out of it.
    const surface = { base: [111, 111, 107] as Rgb, mask: 1 };
    expect(applyPaint(surface, [255, 0, 0]).map(Math.round)).toEqual([111, 0, 0]);
    // And a white dye is not "no paint applied" either -- it is the block.
    expect(applyPaint(surface, [255, 255, 255]).map(Math.round)).toEqual([111, 111, 107]);
  });

  it("comes out of the artifacts the baker actually published", (context) => {
    // The join is the whole path from a cooked texture to a solved pixel, and
    // both ends of it are on disk here: skipping is the same bargain the rest
    // of the app makes, since `generated/` is derived data built from `paks/`.
    const assetMapPath = resolve(GENERATED, "assets-v1.json");
    const texturePath = resolve(GENERATED, "texture-v1/index.json");
    if (!existsSync(assetMapPath) || !existsSync(texturePath)) {
      console.warn(`skipping the artifact join: no baked libraries under ${GENERATED}`);
      context.skip();
      return;
    }
    const assetMap = JSON.parse(readFileSync(assetMapPath, "utf8")) as AssetMap;
    const index = JSON.parse(readFileSync(texturePath, "utf8")) as TextureLibraryIndex;
    const averages = new Map<string, Rgb>(
      index.textures.filter((entry) => entry.average).map((entry) => [entry.path, entry.average!.slice(0, 3) as Rgb]),
    );
    const bases = blockBaseColors(buildAssetLookup(assetMap), averages);
    // 结构金属块 and 积雪块: the two blocks the shipped table calls measured.
    expect(bases.get(1)).toEqual([111, 111, 107]);
    expect(bases.get(121)).toEqual([188, 195, 202]);
    // And the point of doing it for every item rather than by hand: most of the
    // catalog now has a colour, and none of it is the white that was assumed.
    expect(bases.size).toBeGreaterThan(100);
    expect([...bases.values()].filter((base) => base.every((channel) => channel === 255))).toHaveLength(0);
  });
});

describe("the paint store", () => {
  beforeEach(() => {
    usePaintBlockStore.setState({ overrides: {}, baseColors: {} });
  });

  it("assumes white only until the game's own colours arrive", () => {
    expect(usePaintBlockStore.getState().surfaceFor(1).base).toEqual([255, 255, 255]);
    expect(usePaintBlockStore.getState().baseSource(1)).toBe("assumed");
    usePaintBlockStore.getState().setBaseColors(new Map<number, Rgb>([[1, [111, 111, 107]]]));
    expect(usePaintBlockStore.getState().surfaceFor(1).base).toEqual([111, 111, 107]);
    expect(usePaintBlockStore.getState().baseSource(1)).toBe("game");
  });

  it("keeps the measured mask, which no texture carries", () => {
    // The snow cube's 48% lives in a shader graph, not in a map: a base colour
    // read off the game must not overwrite it.
    usePaintBlockStore.getState().setBaseColors(new Map<number, Rgb>([[121, [188, 195, 202]]]));
    expect(usePaintBlockStore.getState().surfaceFor(121)).toEqual({ base: [188, 195, 202], mask: 0.48 });
  });

  it("treats an edit back to the game's own value as no override at all", () => {
    const state = usePaintBlockStore.getState();
    state.setBaseColors(new Map<number, Rgb>([[1, [111, 111, 107]]]));
    state.setSurface(1, { base: [200, 0, 0], mask: 1 });
    expect(usePaintBlockStore.getState().baseSource(1)).toBe("override");
    state.setSurface(1, { base: [111, 111, 107], mask: 1 });
    expect(usePaintBlockStore.getState().overrides[1]).toBeUndefined();
    expect(usePaintBlockStore.getState().baseSource(1)).toBe("game");
  });

  it("publishes only the blocks that are not fully dyeable", () => {
    // What the renderer is handed: one entry for the snow cube, nothing for the
    // dozens of blocks whose dye simply multiplies.
    expect(partialDyeMasks()).toEqual([[121, 0.48]]);
    usePaintBlockStore.getState().setSurface(4, { base: [255, 255, 255], mask: 0.25 });
    expect(partialDyeMasks()).toContainEqual([4, 0.25]);
  });
});

/** One painted actor of `itemId`, dyed `color` in 0-1 floats. */
function record(itemId: number, color: [number, number, number]): { view: DataView; offset: number } {
  const buffer = new ArrayBuffer(UGCA_HEADER_SIZE + UGCA_RECORD_STRIDE);
  const view = new DataView(buffer);
  const offset = UGCA_HEADER_SIZE;
  view.setUint16(offset + 4, itemId, true);
  view.setUint8(offset + 7, UGCA_FLAG_HAS_COLOR);
  color.forEach((value, index) => view.setFloat32(offset + UGCA_COLOR_OFFSET + index * 4, value, true));
  return { view, offset };
}

describe("what an instance contributes to its material", () => {
  const paintable = new Set([1, 121]);

  it("is the dye itself where the whole surface takes dye", () => {
    const { view, offset } = record(1, [0.5, 0.25, 0]);
    expect(instanceColor(view, offset, 1, paintable, new Map([[121, 0.48]]))).toEqual([0.5, 0.25, 0]);
  });

  it("keeps what the mask does not reach, instead of blacking the block out", () => {
    // Dye the snow cube black: the game still shows 52% of its own pale blue,
    // and the raw dye would render it as a hole in the map.
    const { view, offset } = record(121, [0, 0, 0]);
    expect(instanceColor(view, offset, 121, paintable, new Map([[121, 0.48]]))).toEqual([0.52, 0.52, 0.52]);
  });

  it("leaves a fully white dye alone whatever the mask", () => {
    const { view, offset } = record(121, [1, 1, 1]);
    expect(instanceColor(view, offset, 121, paintable, new Map([[121, 0.48]]))).toEqual([1, 1, 1]);
  });

  it("moves in a straight line between the two, so the mask is the whole story", () => {
    // A block at M keeps `1 - M` of itself and scales the rest by the dye: at
    // half dye the snow cube contributes 0.52 + 0.48/2. Nothing else is applied
    // here -- the display curve `paintFormula` carries as a square root is the
    // one the frame is encoded through, once, at the end.
    const { view, offset } = record(121, [0.5, 0.5, 0.5]);
    const contributed = instanceColor(view, offset, 121, paintable, new Map([[121, 0.48]]));
    for (const channel of contributed) expect(channel).toBeCloseTo(0.52 + 0.48 * 0.5, 10);
  });

  it("still refuses to tint an item the game does not let you paint", () => {
    const { view, offset } = record(7, [0.5, 0.5, 0.5]);
    expect(instanceColor(view, offset, 7, paintable, new Map([[7, 0.48]]))).toEqual([1, 1, 1]);
  });

  it("is the dye untouched when nothing has been measured", () => {
    // A viewer with no mask table at all is the old behaviour, which is right
    // for every fully dyeable block and is what the app degrades to.
    const { view, offset } = record(121, [0, 0, 0]);
    expect(instanceColor(view, offset, 121, paintable, null)).toEqual([0, 0, 0]);
  });
});
