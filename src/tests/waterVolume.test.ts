/**
 * 禁弦块, the one item whose `diffuse` is not what it looks like.
 *
 * `MI_Envi_UGC_Water_01`'s only interesting sampler is `FlowWaveTexture`, and
 * `ue_material`'s last-resort guess -- a parameter whose name ends in `Texture`
 * -- takes it for a colour map. `T_Water_Caustics_03_C` is bright ripples on
 * black, so multiplied in as one it drowns the block: an opaque near-black cube
 * veined with dark red, against the pale mint volume the game draws. That is
 * what these tests are guarding, from both ends: that the caustics are added as
 * light, and that the colour and the alpha come from `WaterBaseColor`.
 */

import { describe, expect, it } from "vitest";
import { Color, MeshBasicMaterial, ShaderLib, Texture } from "three";
import type { AssetPart, SurfaceWater } from "../api/loadAssetMap";
import { applyWaterVolume, isWaterVolume, waterUniforms, WATER_FRAGMENT_ANCHOR } from "../scene/actors/WaterVolume";
import { createActorMaterial, surfaceKey } from "../scene/actors/ActorMaterial";

/** What the baker reads off `MI_Envi_UGC_Water_01`. */
const WATER: SurfaceWater = {
  color: [0.0106, 0.625, 0.525],
  wave: [1.6273, 2.0, 1.835],
  tileMetres: 4,
};

function surface(overrides: Partial<AssetPart> = {}): AssetPart {
  return {
    assetKey: "a",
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
    ...overrides,
  };
}

/** 禁弦块: a two-sided translucent unlit cube whose one map is caustics. */
function block(water: SurfaceWater = WATER): AssetPart {
  return surface({
    mode: "translucent",
    twoSided: true,
    unlit: true,
    opacity: 0.618,
    diffuse: "/Game/T_Water_Caustics_03_C.T_Water_Caustics_03_C",
    water,
  });
}

function stockShader() {
  return { vertexShader: ShaderLib.basic.vertexShader, fragmentShader: ShaderLib.basic.fragmentShader };
}

describe("applyWaterVolume", () => {
  it("adds the caustics to the colour rather than multiplying them into it", () => {
    const shader = stockShader();
    applyWaterVolume(shader);
    expect(shader.fragmentShader).toContain("diffuseColor.rgb = waterColor + waterWave * waterCaustics;");
    // The map must not still be reaching `diffuseColor` as a base colour, which
    // is the whole bug: `map_fragment` runs before this anchor, and the
    // assignment above is what discards what it did.
    expect(shader.fragmentShader).toContain("uniform vec3 waterColor;");
    expect(shader.fragmentShader).toContain("uniform vec3 waterWave;");
  });

  it("projects onto the world's horizontal plane, not onto the mesh's UV", () => {
    // `BaseTex UV Tiling` is one scalar of 400 -- four metres -- which is only
    // meaningful as world units. Sampled per face instead, a raft of these
    // blocks would be the same pattern stamped once per cell rather than one
    // continuous body of water.
    const shader = stockShader();
    applyWaterVolume(shader);
    expect(shader.fragmentShader).toContain("texture2D( map, vSurfaceWorld.xz / waterTile ).rgb");
  });

  it("keeps the anchor so the mask and the depth fade still find it", () => {
    const shader = stockShader();
    expect(shader.fragmentShader).toContain(WATER_FRAGMENT_ANCHOR);
    applyWaterVolume(shader);
    expect(shader.fragmentShader).toContain(WATER_FRAGMENT_ANCHOR);
  });

  it("guards the sampler so a viewer with no texture library still compiles", () => {
    const shader = stockShader();
    applyWaterVolume(shader);
    const guard = shader.fragmentShader.indexOf("#ifdef USE_MAP");
    expect(guard).toBeGreaterThan(0);
    expect(shader.fragmentShader.indexOf("texture2D( map,")).toBeGreaterThan(guard);
    // Without a map the block is its flat colour, which is most of what it is.
    expect(shader.fragmentShader).toContain("vec3 waterCaustics = vec3( 0.0 );");
  });
});

describe("waterUniforms", () => {
  it("keeps the ripples above white, because they are light", () => {
    const uniforms = waterUniforms(WATER);
    expect((uniforms.waterColor.value as Color).toArray()).toEqual([0.0106, 0.625, 0.525]);
    const wave = (uniforms.waterWave.value as Color).toArray();
    expect(Math.max(...wave)).toBeGreaterThan(1);
    expect(uniforms.waterTile.value).toBe(4);
  });
});

describe("禁弦块's material", () => {
  it("is a translucent unlit cube at the alpha its colour states", () => {
    const material = createActorMaterial(block(), { map: new Texture() });
    expect(material).toBeInstanceOf(MeshBasicMaterial);
    expect(material.transparent).toBe(true);
    // 0.618 is the alpha of `WaterBaseColor`. The material's own `Opacity`
    // scalar is one, and an opaque block hides the far faces of its own cube --
    // the waterline that makes it read as a volume rather than a painted box.
    expect(material.opacity).toBeCloseTo(0.618, 5);
    expect(material.customProgramCacheKey?.()).toContain("water");
  });

  it("binds the colour and the ripples the artifact carries", () => {
    const material = createActorMaterial(block(), { map: new Texture() });
    const shader = { ...stockShader(), uniforms: {} as Record<string, { value: unknown }> };
    material.onBeforeCompile?.(shader as never, null as never);
    expect(shader.uniforms.waterColor).toBeDefined();
    expect(shader.uniforms.waterWave).toBeDefined();
    expect(shader.fragmentShader).toContain("waterCaustics");
  });

  it("does not take the silhouette weighting, having a map of its own", () => {
    // It is textured, so `isShapeless` was never true for it -- asserted so
    // that a future change to that predicate cannot quietly start fading this
    // block by how edge-on it is.
    const key = createActorMaterial(block(), { map: new Texture() }).customProgramCacheKey?.() ?? "";
    expect(key).not.toContain("silhouette");
    expect(key).not.toContain("flame");
  });

  it("keeps a water surface out of any other batch that samples the same map", () => {
    // The caustics map is shared with the ground preset's water sheet, so the
    // surface's own fields do not tell one of these apart from anything else
    // that happens to sample it.
    const plain = surface({ mode: "translucent", unlit: true, opacity: 0.618, diffuse: "/Game/T_Water_Caustics_03_C.T_Water_Caustics_03_C" });
    expect(surfaceKey(block())).not.toBe(surfaceKey(plain));
    expect(surfaceKey(block())).toBe(surfaceKey(block()));
  });
});

describe("isWaterVolume", () => {
  it("is every surface the water master draws and nothing else", () => {
    expect(isWaterVolume(WATER)).toBe(true);
    expect(isWaterVolume(null)).toBe(false);
  });
});
