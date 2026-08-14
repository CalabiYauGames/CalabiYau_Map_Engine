/**
 * The hazard volumes: 伤害块, 必杀区域 and the four blocks built the same way.
 *
 * Two things are worth pinning here and they are pinned differently. The patch
 * is a string splice, so it is checked the way every other patch in this
 * codebase is -- against the shader three would actually hand it, because an
 * anchor that has stopped existing produces a material that compiles perfectly
 * and does none of what it was patched to do. The parameters are numbers the
 * baker read off the game, so they are checked by working out what they mean on
 * the mesh they were authored against.
 */

import { describe, expect, it } from "vitest";
import { Color, MeshBasicMaterial, ShaderLib, Texture, Vector2 } from "three";
import type { AssetPart, SurfaceFlame } from "../api/loadAssetMap";
import {
  applyFlameShell,
  flameUniforms,
  FLAME_FRAGMENT_ANCHOR,
  FLAME_UV_VARYING,
  isFlameShell,
} from "../scene/actors/FlameVolume";
import { createActorMaterial, surfaceKey } from "../scene/actors/ActorMaterial";
import { ACTOR_UV_VARYING } from "../scene/surfaceCommon";

/** 必杀区域's own ramp and falloff, as the baker publishes them. */
const MUSTDIE: SurfaceFlame = {
  ramp: [[0, 0.355, 1], [0, 0.028, 0.593], [0, 0.018, 1]],
  gradient: [1.5, -0.2],
  tiling: [6, 3],
  pan: [0.12, 0.67],
  contrast: 10,
};
/** 伤害块's, which differs in nothing but the three colours. */
const DAMAGE: SurfaceFlame = {
  ramp: [[1, 0.48, 0.036], [1, 0, 0.028], [1, 0.1, 0]],
  gradient: [1.5, -0.2],
  tiling: [6, 3],
  pan: [0.12, 0.67],
  contrast: 10,
};
/** What the flat inner cube publishes: no ramp, no falloff. */
const CUBE: SurfaceFlame = { ramp: [], gradient: [0, 0], tiling: [1, 1], pan: [0, 0], contrast: 1 };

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

/** The skirt: additive, two-sided, unlit, scrolling one noise map. */
function skirt(flame: SurfaceFlame = MUSTDIE): AssetPart {
  return surface({
    mode: "additive",
    twoSided: true,
    unlit: true,
    diffuse: "/Game/T_Noise_8002.T_Noise_8002",
    uvTiling: [6, 3],
    uvPan: [0.12, 0.67],
    flame,
  });
}

/** The cube inside it: translucent, one-sided, unlit, no maps at all. */
function cube(opacity = 0.5): AssetPart {
  return surface({ mode: "translucent", unlit: true, opacity, tint: [0, 0.328, 0.701], flame: CUBE });
}

function stockShader() {
  return { vertexShader: ShaderLib.basic.vertexShader, fragmentShader: ShaderLib.basic.fragmentShader };
}

describe("isFlameShell", () => {
  it("is the half of the prefab that has a ramp to draw", () => {
    expect(isFlameShell(MUSTDIE)).toBe(true);
    expect(isFlameShell(CUBE)).toBe(false);
    expect(isFlameShell(null)).toBe(false);
  });
});

describe("the vertical falloff the game authored", () => {
  /** `saturate(V * scale + offset)`, which is the whole of the GLSL one-liner. */
  const falloff = (v: number, [scale, offset]: [number, number]) =>
    Math.min(1, Math.max(0, v * scale + offset));

  it("is full at the foot of the block and gone above its head", () => {
    // `S_Envi_FlameBlock_01` is a four-sided skirt whose V runs from 1.0 along
    // its bottom edge to 0.11 along its top -- and its top is 108.5cm up, above
    // the 100cm cell. So 必杀区域's `V * 1.5 - 0.2` is a flame: bright where it
    // meets the floor, out before the mesh ends. Reading V the other way up,
    // which is the easy mistake, inverts exactly this.
    expect(falloff(1.0, MUSTDIE.gradient)).toBe(1);
    expect(falloff(0.11, MUSTDIE.gradient)).toBe(0);
    // And it is a gradient in between rather than a step.
    expect(falloff(0.5, MUSTDIE.gradient)).toBeCloseTo(0.55, 5);
  });

  it("leaves the flat cube alone", () => {
    // `[0, 0]` is what a material with no `UV_Vscale` publishes, and a cube
    // faded to nothing everywhere would simply disappear -- so this is the one
    // case the patch must not be asked to run on.
    expect(isFlameShell(CUBE)).toBe(false);
    expect(falloff(1.0, CUBE.gradient)).toBe(0);
  });
});

describe("applyFlameShell", () => {
  it("colours by the ramp and fades by the mesh's own V", () => {
    const shader = stockShader();
    applyFlameShell(shader);
    expect(shader.fragmentShader).toContain("uniform vec3 flameRampA;");
    expect(shader.fragmentShader).toContain("uniform vec2 flameGradient;");
    expect(shader.fragmentShader).toContain(
      "diffuseColor.a *= clamp( vActorUv.y * flameGradient.x + flameGradient.y, 0.0, 1.0 );",
    );
    // The raw attribute, not one of three's transformed UV varyings: the noise
    // is tiled six by three and scrolled, and a falloff measured in that space
    // would repeat down the block instead of running once up it.
    expect(shader.vertexShader).toContain("vActorUv = uv;");
    expect(shader.fragmentShader).toContain(ACTOR_UV_VARYING);
  });

  it("keeps the anchor so the mask and the depth fade still find it", () => {
    const shader = stockShader();
    expect(shader.fragmentShader).toContain(FLAME_FRAGMENT_ANCHOR);
    applyFlameShell(shader);
    expect(shader.fragmentShader).toContain(FLAME_FRAGMENT_ANCHOR);
  });

  it("divides the UV by the tile rather than multiplying by a repeat count", () => {
    // The single most visible thing about these blocks. `FireTexUV_Tiling` is
    // the size of a tile: the sibling master `M_UGC_Water` spells the same
    // parameter `BaseTex UV Tiling` = 400, and four hundred repeats across a
    // ground plane is meaningless where four metres a repeat is what the water
    // draws. Multiplied instead, a skirt face carries eighteen tiles of noise
    // -- a fine speckle, against the one soft blob the game shows.
    const shader = stockShader();
    applyFlameShell(shader);
    expect(shader.fragmentShader).toContain("vec2 flameUv = ( vFlameUv + flamePan * uvTime ) / flameTiling;");
    expect(shader.fragmentShader).toContain("texture2D( map, flameUv ).r");
    // Not three's map varying: the flame divides by a tile size while ordinary
    // surfaces multiply by a repeat count.
    expect(shader.fragmentShader).not.toContain("texture2D( map, vMapUv )");
  });

  it("keeps noise density stable when a hazard volume is scaled", () => {
    const shader = stockShader();
    applyFlameShell(shader);
    expect(shader.vertexShader).toContain(FLAME_UV_VARYING);
    expect(shader.vertexShader).toContain("length( batchingMatrix[ 0 ].xyz )");
    expect(shader.vertexShader).toContain("vFlameUv *= flameCells;");
    // The fade must still run once over the whole stretched volume. Using the
    // scaled varying here would make a new flame head at every metre.
    expect(shader.fragmentShader).toContain(
      "diffuseColor.a *= clamp( vActorUv.y * flameGradient.x + flameGradient.y, 0.0, 1.0 );",
    );
    expect(shader.fragmentShader).not.toContain("vFlameUv.y * flameGradient.x");
  });

  it("can preserve mesh UVs for a non-stretchable prefab program", () => {
    const shader = stockShader();
    applyFlameShell(shader, false);
    expect(shader.vertexShader).toContain("vec2 flameCells = vec2( 1.0 );");
    expect(shader.vertexShader).not.toContain("length( batchingMatrix[ 0 ].xyz )");
  });

  it("opens the noise back out before it drives the ramp", () => {
    // `T_Noise_8002` occupies about 0.55 to 1.0. Driven by the raw sample the
    // ramp never leaves its top third, and 伤害区's second and third stops are
    // both the same red -- so the skirt comes out one flat colour, which is
    // exactly what it looked like before this term existed.
    const shader = stockShader();
    applyFlameShell(shader);
    expect(shader.fragmentShader).toContain("pow( clamp( texture2D( map, flameUv ).r, 0.0, 1.0 ), flameContrast )");
    expect(flameUniforms(MUSTDIE, { value: 0 }).flameContrast.value).toBe(10);
  });

  it("guards the sampler so a viewer with no texture library still compiles", () => {
    // Without the baked library there is no `map` uniform declared at all, and
    // an unguarded `texture2D( map, ... )` is a compile error rather than a
    // surface that merely looks wrong.
    const shader = stockShader();
    applyFlameShell(shader);
    const sample = shader.fragmentShader.indexOf("texture2D( map, flameUv ).r");
    const guard = shader.fragmentShader.indexOf("#ifdef USE_MAP");
    expect(guard).toBeGreaterThan(0);
    expect(sample).toBeGreaterThan(guard);
    expect(shader.fragmentShader).toContain("float flameLevel = 1.0;");
  });

  it("adds one mesh-UV varying however many patches want it", () => {
    // The opacity mask carries the same varying; two declarations of it is a
    // link error, and the guard in `applyActorUv` is what stops that.
    const once = stockShader();
    applyFlameShell(once);
    const twice = stockShader();
    applyFlameShell(twice);
    applyFlameShell(twice);
    expect(twice.vertexShader.split(ACTOR_UV_VARYING).length - 1).toBe(1);
    expect(twice.vertexShader.split(FLAME_UV_VARYING).length - 1).toBe(1);
    expect(twice.vertexShader).toBe(once.vertexShader);
  });
});

describe("flameUniforms", () => {
  it("publishes the three stops in the order the material declares them", () => {
    // `Color`, `ColorB`, `ColorC`, dim to bright. Four of the six blocks were
    // authored as a clean 0.25/0.66/1.0 brightness ladder, which is what says
    // which end is which; swapping any two turns the ramp inside out.
    const uniforms = flameUniforms(MUSTDIE, { value: 0 });
    expect((uniforms.flameRampA.value as Color).toArray()).toEqual([0, 0.355, 1]);
    expect((uniforms.flameRampB.value as Color).toArray()).toEqual([0, 0.028, 0.593]);
    expect((uniforms.flameRampC.value as Color).toArray()).toEqual([0, 0.018, 1]);
    expect(uniforms.flameGradient.value).toEqual(new Vector2(1.5, -0.2));
  });
});

describe("a hazard volume's material", () => {
  it("draws the skirt additive and unlit with the ramp bound", () => {
    const material = createActorMaterial(skirt(), { map: new Texture() });
    expect(material).toBeInstanceOf(MeshBasicMaterial);
    expect(material.customProgramCacheKey?.()).toContain("flame");
    const shader = { ...stockShader(), uniforms: {} as Record<string, { value: unknown }> };
    material.onBeforeCompile?.(shader as never, null as never);
    expect(shader.uniforms.flameRampA).toBeDefined();
    expect(shader.fragmentShader).toContain("flameGradient");
  });

  it("leaves the flat cube unweighted, which is the whole change to it", () => {
    // Every other untextured translucent volume in the map -- the air walls --
    // is faded by how edge-on it is, or ten of them between the camera and a
    // wall stack up to nine-tenths white. This one is not: the game draws it as
    // one flat colour, and weighting it puts a fresnel rim on a plain box.
    const material = createActorMaterial(cube());
    const key = material.customProgramCacheKey?.() ?? "";
    expect(key).not.toContain("silhouette");
    expect(key).not.toContain("flame");
    const shader = { ...stockShader(), uniforms: {} as Record<string, { value: unknown }> };
    material.onBeforeCompile?.(shader as never, null as never);
    expect(shader.fragmentShader).not.toContain("vFacing");
  });

  it("still writes depth from the cube, so a wall of them tints a pixel once", () => {
    // The reason the silhouette existed at all. Depth writing plus the batch's
    // front-to-back sort is the other half of that answer, and it has to
    // survive: without it, five damage blocks deep is five times the alpha.
    const material = createActorMaterial(cube());
    expect(material.transparent).toBe(true);
    expect(material.depthWrite).toBe(true);
    // And at the alpha the material states, not the ceiling an unreadable one
    // would have been capped to.
    expect(material.opacity).toBe(0.5);
  });

  it("gives 隐身区域 its own much fainter cube", () => {
    expect(createActorMaterial(cube(0.1)).opacity).toBe(0.1);
  });

  it("keeps six identically-built blocks in six batches", () => {
    // One mesh, one blend mode, one noise map, six ramps. Without the ramp in
    // the key they would share a batch and every hazard in the map would come
    // out whichever colour was built first.
    expect(surfaceKey(skirt(MUSTDIE))).not.toBe(surfaceKey(skirt(DAMAGE)));
    expect(surfaceKey(skirt(MUSTDIE))).toBe(surfaceKey(skirt(MUSTDIE)));
  });
});
