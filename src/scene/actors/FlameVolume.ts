// 中文：危险区域/火焰块的裙边着色器：噪波推移色带 + 向上淡出。
import { Color, Vector2 } from "three";
import type { SurfaceFlame } from "../../api/loadAssetMap";
import { applyActorUv } from "../surfaceCommon";

/**
 * The six blocks that act on whoever stands in them.
 *
 * 伤害块, 必杀区域, 回血区域, 回甲区域, 弹药补充区域 and 隐身区域 are one prefab
 * wearing six colours. Each places two static meshes at the same spot:
 *
 * - `S_Envi_FlameBlock_01`, a four-sided skirt with no top or bottom, drawn
 *   two-sided and additive from an unlit material that scrolls one noise map.
 *   It stands 108.5cm tall inside a 100cm cell, so the flame licks up past the
 *   block's head, and it is inset half a centimetre so it never z-fights the
 *   cube inside it.
 * - `S_Envi_FlameBlock_02`, a closed cube at exactly the cell's size, drawn
 *   front-faces-only and translucent from an unlit material with no maps at
 *   all: one colour at one alpha.
 *
 * Both are instances of `M_UGC_Flame`, whose graph the cook strips, so what
 * this reproduces is what its parameters can be pinned to -- see
 * `tools/ugc_asset_map.read_flame_volume`, which is also where the terms
 * deliberately left out are listed and why.
 *
 * The cube needs no shader of its own: a flat unlit colour is what the stock
 * material already draws, and all this file does for it is keep the silhouette
 * weighting away (`ActorMaterial` asks). Everything below is the skirt.
 */

/** Whether this surface is the skirt, which is the half that needs a shader. */
// 中文：判断是否为火焰裙边网格（而非封闭立方体）。
export function isFlameShell(flame: SurfaceFlame | null): boolean {
  return flame !== null && flame.ramp.length === 3;
}

/**
 * Colour the skirt by its ramp, and fade it out towards the top.
 *
 * Three terms, all measured rather than guessed.
 *
 * The noise is sampled at `(uv * surface cells + pan * t) / tiling`, and the
 * divide is the whole reason this patch builds its own coordinate instead of
 * taking the one `applyCellTiling` writes. The instance scale is still part of
 * it: stretching a hazard volume must reveal more noise, otherwise one soft
 * lobe is stretched over the whole wall and the animation appears to slow down.
 * The raw mesh V remains separate for the falloff below, so the flame has one
 * foot and one head rather than restarting at every cell.
 *
 * `FireTexUV_Tiling` is the *size* of a tile, not a
 * repeat count: the sibling master `M_UGC_Water` spells the same parameter as
 * `BaseTex UV Tiling` = 400, and four hundred repeats across a ground plane is
 * meaningless where four metres a repeat is what the water visibly does. At
 * `(6, 3)` a skirt face spans about a sixth of the noise across and a third of
 * it up -- one soft blob to a block, which is what the game draws. Multiplied
 * instead it is eighteen tiles to a face: a fine speckle, and the first thing
 * anyone notices next to a screenshot of the real thing.
 *
 * The ramp is `Color`, `ColorB`, `ColorC`, dim to bright, driven by that noise
 * -- so the map decides where the block is hot and the ramp decides what hot
 * looks like. Three stops rather than a `mix` of two because that is what the
 * instances carry, and the middle one is not the average: 必杀区域's is a navy
 * between two full blues, which is exactly the darkening that reads as depth.
 *
 * The noise is raised to `flameContrast` first, and without that the ramp is
 * wasted: `T_Noise_8002` occupies about 0.55 to 1.0, so the raw sample never
 * leaves the ramp's top third, and 伤害区's second and third stops are the same
 * red -- the whole skirt comes out one flat colour. The exponent is `1 / p`
 * from the material, which is the one remap in its parameter set; see
 * `read_flame_volume` for how firm that reading is.
 *
 * The falloff is `saturate(V * UV_Vscale + UV_Voffset)`. The skirt's V runs from
 * 1.0 along its bottom edge to 0.11 along its top, so 伤害区's `V * 1.5 - 0.2`
 * is one at the foot of the block and reaches zero a few centimetres above its
 * head -- a flame at its base and nothing at its tip. It is applied to alpha,
 * where the additive blend turns it into exactly that.
 *
 * The colour is *replaced* rather than multiplied, which drops the material's
 * own tint (the ramp's first stop, so it would be applied twice) along with the
 * instance's dye. None of the six is paintable -- `colorable` is false in the
 * cooked item table for every one of them -- so whatever colour the record
 * carries is not a dye, and honouring it would tint a hazard marker by accident.
 *
 * Anchored on `alphamap_fragment` like the mask and the depth fade, so all
 * three compose in any order -- this is the only one of the three that writes
 * `diffuseColor.rgb`, and the other two only scale its alpha. Unlike the
 * silhouette and the particle animation, it does not touch the line
 * `diffuseColor` is declared on.
 */
const FLAME_UNIFORMS = /* glsl */ `
	uniform vec3 flameRampA;
	uniform vec3 flameRampB;
	uniform vec3 flameRampC;
	uniform vec2 flameGradient;
	uniform vec2 flameTiling;
	uniform vec2 flamePan;
	uniform float flameContrast;
	uniform float uvTime;
	void main() {`;

/** Noise UV after the instance's non-uniform scale, separate from the falloff UV. */
export const FLAME_UV_VARYING = "varying vec2 vFlameUv;";

const INSTANCE_FLAME_CELLS = /* glsl */ `
		vec3 flameScale = vec3(
			max( length( batchingMatrix[ 0 ].xyz ), 1e-4 ),
			max( length( batchingMatrix[ 1 ].xyz ), 1e-4 ),
			max( length( batchingMatrix[ 2 ].xyz ), 1e-4 )
		);
		vec3 flameFacing = abs( normal );
		vec2 flameCells = flameFacing.x >= flameFacing.y && flameFacing.x >= flameFacing.z
			? vec2( flameScale.z, flameScale.y )
			: flameFacing.y >= flameFacing.z
				? vec2( flameScale.x, flameScale.z )
				: vec2( flameScale.x, flameScale.y );`;

const MESH_FLAME_CELLS = /* glsl */ `
		vec2 flameCells = vec2( 1.0 );`;

function flameVertexPatch(tileByInstanceScale: boolean): string {
  return /* glsl */ `
	#include <batching_vertex>
	vFlameUv = uv;
	#if defined( USE_BATCHING ) && defined( USE_MAP )
${tileByInstanceScale ? INSTANCE_FLAME_CELLS : MESH_FLAME_CELLS}
		vFlameUv *= flameCells;
	#endif
`;
}

/**
 * Guarded on `USE_MAP` because a viewer without the texture library has no
 * noise to sample and no `map` sampler declared to sample it with. One is the
 * brightest stop, which leaves the skirt drawing its top colour with the
 * falloff still on it -- the same degradation every other textured surface
 * makes, rather than a shader that fails to compile.
 */
const FLAME_FRAGMENT = /* glsl */ `
	float flameLevel = 1.0;
	#ifdef USE_MAP
		vec2 flameUv = ( vFlameUv + flamePan * uvTime ) / flameTiling;
		flameLevel = pow( clamp( texture2D( map, flameUv ).r, 0.0, 1.0 ), flameContrast );
	#endif
	diffuseColor.rgb = flameLevel < 0.5
		? mix( flameRampA, flameRampB, flameLevel * 2.0 )
		: mix( flameRampB, flameRampC, flameLevel * 2.0 - 1.0 );
	diffuseColor.a *= clamp( vActorUv.y * flameGradient.x + flameGradient.y, 0.0, 1.0 );
`;

export const FLAME_FRAGMENT_ANCHOR = "#include <alphamap_fragment>";

/** Rewrite one material's stages to draw the skirt of a hazard volume. */
// 中文：为材质注入火焰裙边着色，tileByInstanceScale 时噪波随实例拉伸。
export function applyFlameShell(
  shader: { vertexShader: string; fragmentShader: string },
  tileByInstanceScale = true,
): void {
  applyActorUv(shader);
  if (!shader.vertexShader.includes(FLAME_UV_VARYING)) {
    shader.vertexShader = shader.vertexShader
      .replace("void main() {", `${FLAME_UV_VARYING}\nvoid main() {`)
      .replace("#include <batching_vertex>", flameVertexPatch(tileByInstanceScale));
    shader.fragmentShader = shader.fragmentShader.replace(
      "void main() {",
      `${FLAME_UV_VARYING}\nvoid main() {`,
    );
  }
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", FLAME_UNIFORMS)
    .replace(FLAME_FRAGMENT_ANCHOR, FLAME_FRAGMENT_ANCHOR + FLAME_FRAGMENT);
}

/**
 * The uniforms one skirt needs.
 *
 * `Color.setRGB` writes the working colour space, which is linear, and the
 * parameters were read out of Unreal linear, so the values survive unconverted
 * -- the same trip the surface tint makes in `createActorMaterial`. `uvTime` is
 * the shared clock every scrolling surface runs on and is passed in rather than
 * imported, so that this module owns no state.
 */
// 中文：生成火焰色带与推移参数 uniform。
export function flameUniforms(flame: SurfaceFlame, uvTime: { value: number }): Record<string, { value: unknown }> {
  const [a, b, c] = flame.ramp;
  return {
    flameRampA: { value: new Color().setRGB(a[0], a[1], a[2]) },
    flameRampB: { value: new Color().setRGB(b[0], b[1], b[2]) },
    flameRampC: { value: new Color().setRGB(c[0], c[1], c[2]) },
    flameGradient: { value: new Vector2(flame.gradient[0], flame.gradient[1]) },
    flameTiling: { value: new Vector2(flame.tiling[0], flame.tiling[1]) },
    flamePan: { value: new Vector2(flame.pan[0], flame.pan[1]) },
    flameContrast: { value: flame.contrast },
    uvTime,
  };
}
