// 中文：表面 varying（世界坐标/视深）与着色器 chunk 补丁的共用工具。

/**
 * The two things every screen-space and world-space effect on a surface needs,
 * published once so that four patches do not each compute their own, and the
 * one helper that makes three's own chunks patchable at all.
 *
 * `vSurfaceWorld` is where the fragment stands and `vSurfaceDepth` is how far in
 * front of the eye it is. The height fog wants the first, the sun's cascades
 * want both, and the ambient occlusion wants the second -- and computing any of
 * them from `modelMatrix * position` alone is wrong here, because almost every
 * surface in this map is an instance of a `BatchedMesh` whose real transform
 * lives in `batchingMatrix`. That was invisible while only the ground and the
 * water were fogged: a plain `Mesh` has no batching matrix, so the naive form
 * happened to be right for exactly the two surfaces it was used on.
 *
 * The patch is anchored on `project_vertex` because that is the first point
 * where both the batching matrix and `mvPosition` are in scope, and it keeps
 * the anchor so that the silhouette patch -- which owns the same line -- still
 * finds it whichever order the two run in.
 */

import { ShaderChunk } from "three";

export const SURFACE_VERTEX_ANCHOR = "#include <project_vertex>";

/** Declared beside `main` in both stages, where an include cannot reach. */
export const SURFACE_VARYINGS = "varying vec3 vSurfaceWorld;\nvarying float vSurfaceDepth;\nvoid main() {";

const SURFACE_VERTEX = /* glsl */ `
	#include <project_vertex>
	vec4 surfaceWorld = vec4( transformed, 1.0 );
	#ifdef USE_BATCHING
		surfaceWorld = batchingMatrix * surfaceWorld;
	#endif
	#ifdef USE_INSTANCING
		surfaceWorld = instanceMatrix * surfaceWorld;
	#endif
	vSurfaceWorld = ( modelMatrix * surfaceWorld ).xyz;
	// Positive in front of the camera, which is the sign every split, fade and
	// falloff downstream is quoted in.
	vSurfaceDepth = -mvPosition.z;
`;

/**
 * Rewrite one material's stages to carry the surface's place in the world.
 *
 * Idempotent by construction: the declaration is added only if it is not there
 * already, so a material that fogs *and* shadows *and* occludes still ends up
 * with one varying and one assignment.
 */
// 中文：注入 vSurfaceWorld / vSurfaceDepth，并兼容 BatchedMesh/InstancedMesh 变换。
export function applySurfaceVaryings(shader: { vertexShader: string; fragmentShader: string }): void {
  if (shader.vertexShader.includes("vSurfaceWorld;\nvarying float vSurfaceDepth;")) return;
  shader.vertexShader = shader.vertexShader
    .replace("void main() {", SURFACE_VARYINGS)
    .replace(SURFACE_VERTEX_ANCHOR, SURFACE_VERTEX);
  shader.fragmentShader = shader.fragmentShader.replace("void main() {", SURFACE_VARYINGS);
}

/**
 * The mesh's own UV, carried down untouched.
 *
 * three only publishes a UV varying for the maps it knows about, and every one
 * of those has been transformed -- tiled per cell, scrolled, or both. Two
 * patches want the raw attribute instead: the opacity mask, because a mask is
 * the silhouette of a whole card and tiling it would repeat the edge falloff
 * through the middle, and the hazard volumes' vertical falloff, which is
 * measured off the mesh the artist authored it against.
 *
 * The attribute itself is always declared -- `WebGLProgram` puts `position`,
 * `normal` and `uv` in every vertex prefix -- so a varying of its own is the
 * whole cost. Idempotent for the same reason `applySurfaceVaryings` is: a
 * surface that masks *and* flames still ends up with one varying.
 */
export const ACTOR_UV_ANCHOR = "#include <uv_vertex>";
export const ACTOR_UV_VARYING = "varying vec2 vActorUv;";

const ACTOR_UV_VERTEX = /* glsl */ `
	#include <uv_vertex>
	vActorUv = uv;
`;

// 中文：原样传递网格 UV（不受平铺/滚动影响），供遮罩等使用。
export function applyActorUv(shader: { vertexShader: string; fragmentShader: string }): void {
  if (shader.vertexShader.includes(ACTOR_UV_VARYING)) return;
  shader.vertexShader = shader.vertexShader
    .replace("void main() {", `${ACTOR_UV_VARYING}\nvoid main() {`)
    .replace(ACTOR_UV_ANCHOR, ACTOR_UV_VERTEX);
  shader.fragmentShader = shader.fragmentShader.replace("void main() {", `${ACTOR_UV_VARYING}\nvoid main() {`);
}

/**
 * Splice a stock chunk's own source in over its `#include`, so that a patch can
 * anchor on a line *inside* it.
 *
 * Every other patch here anchors on the include directive itself and re-emits
 * it, which is what keeps them composable. Two cannot: the two-channel normals
 * and the rotated ORM channels have to rewrite a line three writes, and that
 * line does not exist yet when `onBeforeCompile` runs -- the resolver has not
 * been near the shader. `String.replace` answers a missing anchor by returning
 * the string unchanged, so both compiled perfectly and did nothing at all, and
 * the symptom was not a black surface but a slightly wrong one: with the blue
 * channel of a two-channel map reading zero, `xyz * 2.0 - 1.0` gives every
 * fragment a tangent normal pointing straight into the surface, and the ground
 * came out six times too dark.
 *
 * Expanding the chunk here puts those lines in reach. The resolver still runs
 * over the result, so a chunk that itself includes others is unaffected, and
 * this is idempotent: an include already expanded is left exactly as it is.
 */
// 中文：把内置 chunk 展开成源码，以便在 chunk 内部的代码行上打补丁。
export function expandChunk(source: string, name: keyof typeof ShaderChunk): string {
  const include = `#include <${String(name)}>`;
  return source.includes(include) ? source.replace(include, ShaderChunk[name]) : source;
}
