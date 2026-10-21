// 中文：远处反射衰减——用环境探针代替屏幕空间反射时的距离补偿。

/**
 * How far a reflection reaches.
 *
 * The game's polished surfaces are lit by two different things and this viewer
 * only has one of them. Unreal reflects the near field with **screen-space
 * reflections** -- `ScreenSpaceReflectionQuality` is 100 on two of the three
 * skies -- and falls back to a reflection capture only for what the trace
 * misses. A screen-space trace is short by construction: it can only reflect
 * what is already on screen, and it fades out as the ray leaves the frame. A
 * radiance probe has no such limit, so binding one as `scene.environment` gives
 * every surface in the map the same mirror whether it is two metres away or two
 * hundred.
 *
 * That is not a subtle difference here. Most of the map's wall blocks are half
 * metallic -- `T_Envi_UGC_Wall_03a_ORM` reads 0.49 -- and a metal surface takes
 * *all* of its colour from the reflection, so a distant wall stopped being a
 * wall and became a picture of the sky. The far half of a map read as a sheet
 * of chrome, which is the one thing the game's own screenshots never do.
 *
 * So the indirect specular is faded out with distance: the image within
 * `REFLECTION_NEAR`, a plain sheen by `REFLECTION_FAR`. It is deliberately not
 * a physical model -- a reflection does not weaken with distance -- it is this
 * viewer standing in for the reason the game's does.
 *
 * **What it fades towards is the ambient, not zero.** Over a uniform
 * environment of radiance L a surface receives an irradiance of pi L, so
 * `irradiance * RECIPROCAL_PI` is exactly the same light with the image taken
 * out of it. Fading to zero instead is not a weaker version of this, it is a
 * different thing: a metal takes *all* of its response from the specular term,
 * so the half-metallic picture walls came out at about half the brightness and
 * saturation of the matte blocks beside them -- visible as a handful of blocks
 * in a painting being wrong while the rest matched.
 *
 * The uniforms are shared singletons like the fog's and the sun's, so the
 * numbers can move without recompiling the map's eighty-odd materials.
 */

// 中文：反射完整保留的近距阈值（场景米）与退化为纯光泽的远距阈值。
/** Scene metres within which a surface reflects its surroundings in full. */
const REFLECTION_NEAR = 6;
/** Scene metres beyond which what is left is a plain sheen. */
const REFLECTION_FAR = 26;
// 中文：共享 uniform 单例，修改数值无需重编材质。
export const reflectionRangeUniforms = {
  reflectionNear: { value: REFLECTION_NEAR },
  reflectionFar: { value: REFLECTION_FAR },
};

/**
 * Switch the whole thing on or off, which is the game's own 屏幕空间反射 row.
 *
 * Off is not "fade from further away", it is no *image* at any distance --
 * including right up against a surface, where a probe is at its most obviously
 * wrong: walk a camera into a half-metallic wall and the wall becomes a mirror
 * filling the frame, which is the one thing a screen-space trace would never
 * do. So the near band goes with the far one.
 *
 * Off never means darker, though. The fade lands on the ambient rather than on
 * zero, so a surface keeps every bit of the light it had and loses only the
 * picture in it.
 */
// 中文：开关反射；关闭时近远阈值归零，使表面只剩无图像的环境光照。
export function setReflectionsEnabled(enabled: boolean): void {
  reflectionRangeUniforms.reflectionNear.value = enabled ? REFLECTION_NEAR : 0;
  reflectionRangeUniforms.reflectionFar.value = enabled ? REFLECTION_FAR : 0.0001;
}

const REFLECTION_UNIFORMS = /* glsl */ `
	uniform float reflectionNear;
	uniform float reflectionFar;
`;

/**
 * The include that gathers the environment map into `radiance`, which is the
 * one term that *is* the reflection.
 *
 * Anchoring on `reflectedLight.indirectSpecular` instead -- the accumulated
 * total, one stage later -- looks equivalent and is not. three adds two things
 * to that: `radiance * singleScattering`, which is the environment, and
 * `multiScattering * cosineWeightedIrradiance`, which is the energy a rough
 * surface scatters more than once and is computed from the *diffuse* irradiance
 * with the surface's own specular colour. Fading the sum therefore dragged each
 * surface's own albedo out with the reflection: measured against the frame with
 * reflections off, what the pass added to open grass came back green
 * `(0.0012, 0.0044, 0.0011)` -- the grass, not the sky.
 *
 * Scaling `radiance` between `lights_fragment_maps` and `lights_fragment_end`
 * hits the environment alone and leaves the scattering compensation whole. It
 * is a line of `meshphysical_frag` rather than of a chunk, so it is reachable
 * at `onBeforeCompile` without expanding anything -- see `expandChunk` for what
 * the other case costs.
 */
// 中文：片元补丁锚点：在光照合成阶段替换，仅作用于 radiance 而非总镜面项。
export const REFLECTION_ANCHOR = "#include <lights_fragment_maps>";

const REFLECTION_FRAGMENT = /* glsl */ `
	#include <lights_fragment_maps>
	#if defined( RE_IndirectSpecular ) && defined( USE_ENVMAP )
	{
		float reflectionFade = clamp(
			( vSurfaceDepth - reflectionNear ) / max( reflectionFar - reflectionNear, 0.0001 ), 0.0, 1.0 );
		// Smoothstep rather than the raw ratio: a linear fade puts a visible band
		// across a long wall at exactly the distance it starts.
		reflectionFade = reflectionFade * reflectionFade * ( 3.0 - 2.0 * reflectionFade );
		// Faded *towards the ambient*, not towards nothing. Over a uniform
		// environment of radiance L a surface receives an irradiance of pi L, so
		// this is the same light the surface was already getting, with the image
		// taken out of it -- the reflection stops being a mirror and becomes a
		// sheen. Scaling to zero instead is what put the colour error on the
		// picture walls: they are half metallic, a metal takes *all* of its
		// response from the specular term, and deleting it left those blocks at
		// about half the brightness and saturation of the ones beside them.
		radiance = mix( radiance, irradiance * RECIPROCAL_PI, reflectionFade );
	}
	#endif
`;

/**
 * Fade one lit material's reflections out with distance.
 *
 * Reads `vSurfaceDepth`, so the caller has to have applied
 * `applySurfaceVaryings` first -- every lit surface here already does, for the
 * fog and the cascades.
 */
// 中文：向材质注入反射距离衰减；依赖 vSurfaceDepth（需先应用表面 varying）。
export function applyReflectionRange(shader: { fragmentShader: string }): void {
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", REFLECTION_UNIFORMS + "\nvoid main() {")
    .replace(REFLECTION_ANCHOR, REFLECTION_FRAGMENT);
}
