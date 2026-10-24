// 中文：把游戏材质参数翻译成 Three 材质，并注入各类着色器补丁。
import {
  AdditiveBlending,
  Color,
  DoubleSide,
  FrontSide,
  MeshBasicMaterial,
  MeshStandardMaterial,
  RED_GREEN_RGTC2_Format,
  ShaderChunk,
  Vector2,
  Vector3,
  Vector4,
  type Texture,
} from "three";
import { isBlended, type AssetPart, type SurfaceAnimation } from "../../api/loadAssetMap";
import type { PartUGCBase } from "../../api/contracts";
import { applySurfaceFog, sceneFogUniforms } from "../heightFog";
import { applySunShadow, sunShadowUniforms } from "../shadows/SunShadow";
import { applyReflectionRange, reflectionRangeUniforms } from "../reflectionRange";
import { applyAmbientOcclusion, ambientOcclusionUniforms } from "../ssao/AmbientOcclusion";
import { applyActorUv, applySurfaceVaryings, expandChunk, SURFACE_VERTEX_ANCHOR } from "../surfaceCommon";
import { applyFlameShell, flameUniforms, isFlameShell } from "./FlameVolume";
import { applyWaterVolume, isWaterVolume, waterUniforms } from "./WaterVolume";

/**
 * Everything about a part except its geometry.
 *
 * Two parts that agree on all of this can share one batch, so the surface is
 * also what the batch is keyed by -- `surfaceKey` and `createActorMaterial`
 * have to stay in step, which is why they live together.
 */
export type ActorSurface = Pick<
  AssetPart,
  | "blocksPlacement"
  | "mode"
  | "opacity"
  | "alphaTest"
  | "twoSided"
  | "diffuse"
  | "normal"
  | "orm"
  | "ormPacking"
  | "tint"
  | "unlit"
  | "ugcBase"
  | "characterSilhouette"
  | "uvTiling"
  | "uvPan"
  | "mask"
  | "maskChannel"
  | "maskIntensity"
  | "maskTiling"
  | "maskOffset"
  | "maskPan"
  | "maskClamp"
  | "depthFade"
  | "flame"
  | "water"
  | "rangeFade"
  | "animation"
>;

/** The maps a surface samples, once they have been resolved to textures. */
export interface SurfaceTextures {
  map?: Texture | null;
  normalMap?: Texture | null;
  /** Occlusion, roughness and metalness in one map; bound to all three slots. */
  orm?: Texture | null;
  /** The opacity mask the surface is cut to. */
  mask?: Texture | null;
}

/** The material a batch is drawn with; lit or not, it is one of these two. */
export type ActorMaterial = MeshStandardMaterial | MeshBasicMaterial;

// Which modes blend is a property of the surface rather than of the material
// built from it, so it is defined beside the mode itself and re-exported here
// for the batch, which asks the question in the same breath as building one.
export { isBlended };

/**
 * The clock every animated surface scrolls against.
 *
 * Scroll speed and tiling differ per material, but the time does not, and a
 * uniform object shared by every patched program is what lets one assignment
 * per frame drive all of them. It is deliberately not the wall clock: a paused
 * or backgrounded viewer should resume where it stopped rather than jump.
 */
const uvTime = { value: 0 };

/**
 * Placement-preview opacity, applied after the surface has resolved its shape.
 *
 * Mutating `material.opacity` is not equivalent for an opaque textured actor:
 * three multiplies a colour map's alpha into `diffuseColor.a`, and many opaque
 * maps carry an unused alpha channel (the pumpkin's is entirely zero). Turning
 * that material transparent therefore makes the preview depend on data the
 * original surface ignores; several props disappear completely or leave only
 * one prefab part behind. A formerly opaque surface replaces that unused alpha
 * with the preview opacity. Masked and blended surfaces keep their authored
 * alpha, with the preview fade applied only after the mask cutoff has run.
 */
const PREVIEW_OPACITY_ANCHOR = "#include <alphatest_fragment>";
const PREVIEW_OPACITY_UNIFORM = "uniform float previewOpacity;";

/** Add a late alpha multiplier to a material built for a placement preview. */
export function applyPreviewOpacity(
  material: ActorMaterial,
  opacity: number,
  selfOccluding = false,
): void {
  const multiplier = Number.isFinite(opacity) ? Math.min(1, Math.max(0, opacity)) : 1;
  const preservesSurfaceAlpha = material.transparent || material.alphaTest > 0;
  const previousCompile = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    previousCompile.call(material, shader, renderer);
    shader.uniforms.previewOpacity = { value: multiplier };
    shader.fragmentShader = shader.fragmentShader
      .replace("void main() {", `${PREVIEW_OPACITY_UNIFORM}\nvoid main() {`)
      .replace(
        PREVIEW_OPACITY_ANCHOR,
        `${PREVIEW_OPACITY_ANCHOR}
diffuseColor.a ${preservesSurfaceAlpha ? "*=" : "="} previewOpacity;
${selfOccluding ? `
// Every layer at this screen pixel uses the same decision. Body and clothing
// therefore cannot fill one another's discarded preview pixels.
float previewThreshold = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );
if ( diffuseColor.a < previewThreshold ) discard;
diffuseColor.a = 1.0;` : ""}`,
      );
  };
  material.customProgramCacheKey = () => `${previousKey()}:${selfOccluding ? "preview-self-occluding" : "preview"}`;
  // A character is made from overlapping body and clothing geometry. Blending
  // those layers would reveal the very detail its silhouette is meant to hide.
  // A shared screen-space mask fades the preview while every surviving
  // fragment remains opaque and participates in depth testing exactly once.
  material.transparent = !selfOccluding;
  material.depthWrite = selfOccluding;
  material.needsUpdate = true;
}

// 中文：推进共享动画时钟（秒），循环取模避免浮点精度劣化。
export function advanceActorTime(seconds: number): void {
  // Wrapped well beyond any tiling period so a long session cannot walk the
  // float into the range where a UV offset visibly quantises.
  uvTime.value = (uvTime.value + seconds) % 3600;
}

export function actorTime(): number {
  return uvTime.value;
}

/**
 * The opaque scene's depth, and what a fragment needs to compare against it.
 *
 * Held here, shared by every material that fades against it, for the same
 * reason `uvTime` is: one assignment per frame drives all of them. The scene
 * pass cannot read the depth it is writing, so this is a texture the depth
 * prepass filled before it -- see `scene/SceneDepth.ts`.
 *
 * `sceneDepthReady` is what makes the fade safe to compile into a material that
 * may never get a depth texture. The prepass is skipped without acceleration
 * and rebuilt whenever the renderer is, and a shader that sampled an unbound
 * sampler would read zero -- the near plane -- and fade every effect in the map
 * to nothing. At zero the fade is mixed out entirely instead.
 */
const sceneDepthMap: { value: Texture | null } = { value: null };
/** Near and far, the two terms that turn a depth sample into a view distance. */
const sceneDepthRange = { value: new Vector2(0.01, 2500) };
/** Drawing-buffer pixels, which is what `gl_FragCoord.xy` is measured in. */
const sceneDepthSize = { value: new Vector2(1, 1) };
const sceneDepthReady = { value: 0 };

// 中文：写入深度预通道结果及其近远平面，供深度淡出使用。
export function setSceneDepth(
  texture: Texture,
  width: number,
  height: number,
  near: number,
  far: number,
): void {
  sceneDepthMap.value = texture;
  sceneDepthSize.value.set(Math.max(1, width), Math.max(1, height));
  sceneDepthRange.value.set(near, far);
  sceneDepthReady.value = 1;
}

/** Stand every depth fade down, leaving the surfaces at their own opacity. */
export function clearSceneDepth(): void {
  sceneDepthMap.value = null;
  sceneDepthReady.value = 0;
}

export function sceneDepthAvailable(): boolean {
  return sceneDepthReady.value === 1;
}

/**
 * Tile a stretched block's texture per cell, and scroll it if it scrolls.
 *
 * Two things happen to a UV here that cannot happen on the material.
 *
 * Players build by stretching one atom: the sample map's glass column is a
 * single actor scaled 5x21x5, which is twenty-one blocks tall rather than one
 * tall block, and the game tiles its material to match. The scale lives in the
 * per-instance matrix, while `Texture.repeat` belongs to the material -- and a
 * material is shared by every instance in its batch, ninety thousand of which
 * are unstretched. The two axes tangent to a face come from its normal, which
 * is exact for the axis-aligned boxes that all but one of the stretchable items
 * are, and a sensible pick for the wedge that is not.
 *
 * The effects then scroll that map: a flame is one noise texture panning at
 * (0.12, 0.67) cells per second over a still mesh, and the beams and rings are
 * the same trick. `Texture.offset` cannot express it either, because the atlas
 * of noise maps is shared across materials that pan at different speeds, so
 * both the rate and the tiling arrive as uniforms.
 *
 * An unscaled, unanimated instance multiplies by one and adds zero, so the
 * 99.5% of actors that are neither stretched nor animated are untouched.
 */
const INSTANCE_CELL_COUNT = /* glsl */ `
		vec3 cellScale = vec3(
			length( batchingMatrix[ 0 ].xyz ),
			length( batchingMatrix[ 1 ].xyz ),
			length( batchingMatrix[ 2 ].xyz )
		);
		vec3 facing = abs( normal );
		vec2 cells = facing.x >= facing.y && facing.x >= facing.z
			? vec2( cellScale.z, cellScale.y )
			: facing.y >= facing.z
				? vec2( cellScale.x, cellScale.z )
				: vec2( cellScale.x, cellScale.y );`;

const MESH_CELL_COUNT = /* glsl */ `
		vec2 cells = vec2( 1.0 );`;

function cellTilingPatch(tileByInstanceScale: boolean): string {
  return /* glsl */ `
	#include <batching_vertex>
	#if defined( USE_BATCHING ) && ( defined( USE_MAP ) || defined( USE_NORMALMAP ) || defined( USE_AOMAP ) || defined( USE_ROUGHNESSMAP ) || defined( USE_METALNESSMAP ) )
${tileByInstanceScale ? INSTANCE_CELL_COUNT : MESH_CELL_COUNT}
		vec2 cellUv = uv * cells * uvTiling + uvPan * uvTime;
		#ifdef USE_MAP
			vMapUv = ( mapTransform * vec3( cellUv, 1 ) ).xy;
		#endif
		// Every other map of the set walks the same surface, so it takes the same
		// coordinate. Leaving them on the stock UV would tile a stretched block's
		// colour while its grout lines and roughness stayed smeared over the whole
		// twenty-one metres, which reads worse than no normal map at all.
		#ifdef USE_NORMALMAP
			vNormalMapUv = ( normalMapTransform * vec3( cellUv, 1 ) ).xy;
		#endif
		#ifdef USE_AOMAP
			vAoMapUv = ( aoMapTransform * vec3( cellUv, 1 ) ).xy;
		#endif
		#ifdef USE_ROUGHNESSMAP
			vRoughnessMapUv = ( roughnessMapTransform * vec3( cellUv, 1 ) ).xy;
		#endif
		#ifdef USE_METALNESSMAP
			vMetalnessMapUv = ( metalnessMapTransform * vec3( cellUv, 1 ) ).xy;
		#endif
	#endif
`;
}

/** Declared before `main`, where the patched body can reach them. */
const CELL_TILING_UNIFORMS = /* glsl */ `
	uniform vec2 uvTiling;
	uniform vec2 uvPan;
	uniform float uvTime;
	void main() {`;

/** Where the tiling is spliced in: `batchingMatrix` does not exist before it. */
export const CELL_TILING_ANCHOR = "#include <batching_vertex>";

/**
 * Take a shapeless volume's shape from its silhouette.
 *
 * A translucent surface with no diffuse has nothing to draw its form out of --
 * the game's base material builds it in the shader graph, which is not in the
 * cooked data. Drawn flat, each face covers its whole area at a constant alpha,
 * and the map is built out of eighteen thousand one-metre air-wall blocks: ten
 * of them between the camera and a wall stack up to `1 - 0.8^10`, which is
 * nine-tenths white. The interior of every building disappeared into fog.
 *
 * Weighting the alpha by how edge-on the surface is fixes that, and is what the
 * material does in the game: a face pointed at the camera almost vanishes, a
 * face seen edge-on stays. A slab of blocks then reads as its own silhouette
 * and internal edges -- the lattice a builder is looking for -- rather than as
 * an even wash, and the accumulation collapses because the faces that used to
 * stack up are precisely the ones now near zero.
 *
 * It is deliberately limited to surfaces with no texture. Anything with a
 * diffuse already has a shape, and this would eat it.
 */
const SILHOUETTE_POWER = 1.6;
/** What is left dead-on, so a single pane is still visible face-first. */
const SILHOUETTE_FLOOR = 0.18;

const SILHOUETTE_VERTEX = /* glsl */ `
	#include <project_vertex>
	vec3 silhouetteNormal = normal;
	#ifdef USE_BATCHING
		silhouetteNormal = mat3( batchingMatrix ) * silhouetteNormal;
	#endif
	// Guarded rather than normalized outright. Several effects meshes are cards
	// flattened to zero thickness on one axis, and computed normals on a
	// degenerate triangle come out as the zero vector -- normalizing that yields
	// NaN, one NaN fragment poisons the bloom pass's downsample chain, and the
	// whole frame goes black. A surface whose normal cannot be read is treated as
	// facing the camera, which is the quiet answer.
	vec3 silhouetteView = normalMatrix * silhouetteNormal;
	vec3 silhouetteToEye = -mvPosition.xyz;
	float silhouetteNormalLength = length( silhouetteView );
	float silhouetteEyeLength = length( silhouetteToEye );
	vFacing = ( silhouetteNormalLength > 0.0 && silhouetteEyeLength > 0.0 )
		? abs( dot( silhouetteView / silhouetteNormalLength, silhouetteToEye / silhouetteEyeLength ) )
		: 1.0;
`;

const SILHOUETTE_FRAGMENT = /* glsl */ `
	vec4 diffuseColor = vec4( diffuse, opacity );
	diffuseColor.a *= mix( 1.0, ${SILHOUETTE_FLOOR.toFixed(3)}, pow( clamp( vFacing, 0.0, 1.0 ), ${SILHOUETTE_POWER.toFixed(3)} ) );
`;

export const SILHOUETTE_VERTEX_ANCHOR = "#include <project_vertex>";
export const SILHOUETTE_FRAGMENT_ANCHOR = "vec4 diffuseColor = vec4( diffuse, opacity );";

/**
 * Rewrite one material's stages to fade where it faces the camera.
 *
 * The varying is declared beside `main` in both stages rather than in the
 * chunk, because three resolves includes after this runs and a declaration
 * inside `main` would not reach the fragment stage.
 */
// 中文：按朝向透明度画出无贴图的半透明体积，避免堆叠发白。
export function applySilhouetteAlpha(shader: { vertexShader: string; fragmentShader: string }): void {
  shader.vertexShader = shader.vertexShader
    .replace("void main() {", "varying float vFacing;\nvoid main() {")
    .replace(SILHOUETTE_VERTEX_ANCHOR, SILHOUETTE_VERTEX);
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", "varying float vFacing;\nvoid main() {")
    .replace(SILHOUETTE_FRAGMENT_ANCHOR, SILHOUETTE_FRAGMENT);
}

/**
 * Rewrite one material's vertex stage to tile per cell and scroll.
 *
 * `uv_vertex` runs before `batching_vertex`, so the stock `vMapUv` is computed
 * while the instance matrix is still out of scope; the varying is simply
 * recomputed once it is in scope.
 */
// 中文：按实例缩放分格平铺 UV，使拉伸块保持单元尺寸的纹理。
export function applyCellTiling(vertexShader: string, tileByInstanceScale = true): string {
  return vertexShader
    .replace("void main() {", CELL_TILING_UNIFORMS)
    .replace(CELL_TILING_ANCHOR, cellTilingPatch(tileByInstanceScale));
}

/**
 * Rebuild the third component of a two-channel normal map.
 *
 * Every normal map in the game is cooked as BC5, which stores X and Y and
 * nothing else -- the format exists because a unit vector's Z is implied. A
 * sampler returns zero for the missing channel, so the stock chunk's
 * `xyz * 2.0 - 1.0` yields a Z of minus one and every lit surface faces away
 * from itself. The square root is the reconstruction the format is designed
 * around, clamped because interpolation and block compression can push the
 * length of the XY pair a hair past one.
 *
 * The line being replaced is inside `normal_fragment_maps`, which is why this
 * goes through `expandChunk`: at `onBeforeCompile` the shader still says
 * `#include`, and for one release this patch matched nothing and shipped every
 * normal-mapped surface -- the whole map and the ground under it -- shaded at
 * about a sixth of the light it should have had.
 */
export const NORMAL_MAP_ANCHOR = "vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;";
const NORMAL_MAP_RECONSTRUCTED = /* glsl */ `vec3 mapN = vec3( texture2D( normalMap, vNormalMapUv ).xy * 2.0 - 1.0, 0.0 );
	mapN.z = sqrt( max( 1.0 - dot( mapN.xy, mapN.xy ), 0.0 ) );`;

// 中文：重建 BC5 双通道法线图的 Z 分量。
export function applyTwoChannelNormals(fragmentShader: string): string {
  return expandChunk(fragmentShader, "normal_fragment_maps").replace(NORMAL_MAP_ANCHOR, NORMAL_MAP_RECONSTRUCTED);
}

/** Keep the cooked UGC albedo clamp separate from its independent HDR emission. */
function applyUGCBase(
  shader: { fragmentShader: string },
  surface: PartUGCBase,
): void {
  const emission = surface.emissive === null
    ? "vec3 ugcEmission = ugcSelectionColor.rgb * ugcSelectionColor.a;"
    : `vec3 ugcEmission = ugcDiffuseAlpha
  * mix( vec3( 1.0 ), ugcUntintedBase, ugcEmissiveColor.a )
  * ugcEmissiveIntensity * ugcEmissiveColor.rgb;
ugcEmission = mix( ugcEmission, ugcSelectionColor.rgb, ugcSelectionColor.a );`;
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", `uniform vec3 ugcDyeColor;
uniform vec4 ugcSelectionColor;
${surface.emissive === null ? "" : "uniform vec4 ugcEmissiveColor;\nuniform float ugcEmissiveIntensity;"}
void main() {`)
    .replace("#include <color_fragment>", /* glsl */ `
vec3 ugcUntintedBase = diffuseColor.rgb;
float ugcDiffuseAlpha = 1.0;
#ifdef USE_MAP
  ugcDiffuseAlpha = sampledDiffuseColor.a;
#endif
vec3 ugcRawDye = vec3( 1.0 );
#if defined( USE_COLOR_ALPHA )
  ugcRawDye = vColor.rgb;
#elif defined( USE_COLOR )
  ugcRawDye = vColor;
#endif
float ugcDyeMask = 1.0;
#ifdef USE_ROUGHNESSMAP
  ugcDyeMask = texture2D( roughnessMap, vRoughnessMapUv ).a;
#endif
diffuseColor.rgb = clamp(
  ugcUntintedBase * ( vec3( 1.0 - ugcDyeMask ) + ugcDyeMask * ugcRawDye * ugcDyeColor ),
  vec3( 0.0 ), vec3( 1.0 )
);
${emission}
`)
    .replace("#include <emissivemap_fragment>", "totalEmissiveRadiance = max( ugcEmission, vec3( 0.0 ) );");
}

/**
 * Rotate the packed map's channels for the materials that pack them the other
 * way.
 *
 * three's chunks are written for Unreal's usual occlusion/roughness/metalness
 * order, which is what seventy of the seventy-three packed maps use. The
 * weapon, crystal and supply-box materials ship `_RMO` instead -- the same
 * three channels rotated once -- and reading one as the other trades a
 * surface's roughness for its ambient occlusion, which is the difference
 * between a matte crystal and a mirrored one.
 *
 * Each of the three lives in a chunk of its own, so each is expanded before it
 * is rewritten; see `expandChunk`, and `NORMAL_MAP_ANCHOR` for what silently
 * not doing it looks like.
 */
const RMO_SWIZZLES: readonly (readonly [keyof typeof ShaderChunk, string, string])[] = [
  ["roughnessmap_fragment", "roughnessFactor *= texelRoughness.g;", "roughnessFactor *= texelRoughness.r;"],
  ["metalnessmap_fragment", "metalnessFactor *= texelMetalness.b;", "metalnessFactor *= texelMetalness.g;"],
  ["aomap_fragment", "texture2D( aoMap, vAoMapUv ).r", "texture2D( aoMap, vAoMapUv ).b"],
];

// 中文：对使用 RMO 通道顺序的贴图重排采样通道。
export function applyRotatedOrmChannels(fragmentShader: string): string {
  return RMO_SWIZZLES.reduce(
    (shader, [chunk, from, to]) => expandChunk(shader, chunk).replace(from, to),
    fragmentShader,
  );
}

/** Whether a surface has to take its shape from its silhouette. */
export function isShapeless(surface: ActorSurface): boolean {
  return isBlended(surface.mode) && surface.diffuse === "" && surface.mask === "";
}

/**
 * Cut a surface to the shape its own material declares.
 *
 * The game's effects master multiplies its colour map by a second sampler
 * before that product becomes opacity, and that mask is the entire shape of the
 * effect: `T_Mask_Yy_017`, which the wind tunnel uses, is a soft oval that
 * reaches black at every border, and several of the others are plain 1x256
 * falloff ramps. Only the texture parameter survives cooking, not the graph
 * that multiplies it -- so without this a card covers its whole quad at a
 * constant alpha, and what the viewer drew was the rectangle of the mesh rather
 * than the wisp the rectangle was meant to carry. Forty-four of the fifty-seven
 * particle-derived parts in the map declare one.
 *
 * It samples the mesh's own UV, not the per-cell one `CELL_TILING` builds. A
 * stretched block tiles its colour per cell, but a mask is the silhouette of
 * the whole card, and tiling that would repeat the edge falloff through the
 * middle of the surface.
 *
 * The clamp is a uniform rather than sampler state because one mask map is
 * shared by materials that disagree about it -- and a falloff ramp addressed
 * past its end wraps round to the opposite end, which puts a hard line exactly
 * where the fade was supposed to finish.
 */
const OPACITY_MASK_UNIFORMS = /* glsl */ `
	uniform sampler2D maskMap;
	uniform vec2 maskTiling;
	uniform vec2 maskOffset;
	uniform vec2 maskPan;
	uniform vec2 maskClamp;
	uniform float maskIntensity;
	uniform float uvTime;
	void main() {`;

const opacityMaskFragment = (channel: "r" | "a"): string => /* glsl */ `
	vec2 actorMaskUv = vActorUv * maskTiling + maskOffset + maskPan * uvTime;
	actorMaskUv = mix( actorMaskUv, clamp( actorMaskUv, 0.0, 1.0 ), maskClamp );
	diffuseColor.a *= clamp( texture2D( maskMap, actorMaskUv ).${channel} * maskIntensity, 0.0, 1.0 );
`;

/**
 * Where opacity is shaped: after the colour map and the instance's own paint
 * have landed in `diffuseColor`, and before the alpha test reads it.
 *
 * It is deliberately not the line the silhouette and animation patches rewrite.
 * Those two replace the declaration of `diffuseColor` itself and are mutually
 * exclusive; anchoring here instead means the mask and the depth fade compose
 * with either of them, and with each other, without any of the four having to
 * know which of the others ran.
 */
export const SURFACE_OPACITY_ANCHOR = "#include <alphamap_fragment>";

/**
 * Fade a range readout out as the camera pulls away from it.
 *
 * 防御塔's attack-range spheres are the only surfaces this runs on, and the
 * reason is in `RANGE_SPHERE_MESH`: they are not a thing in the world but a
 * statement about the actor inside them, and left at full strength a couple of
 * towers put two cream balls across the whole frame.
 *
 * **Per instance, and measured in the ball's own radii.** Both halves of that
 * were once the other way and both were wrong once the ball started following
 * `TurretAttackRange`. Per *fragment* against the eye meant a big ball showed
 * only the cap nearest the camera -- the far side is beyond the fade before the
 * near side has reached it -- so the one readout a builder wants whole was the
 * one that never was. And a constant distance is a constant only for the ten
 * metres it was tuned at: a sixty-metre ball is past `rangeFade.y` everywhere,
 * including from inside it, so a tower set to maximum range showed nothing at
 * all.
 *
 * Dividing the distance by the instance's own scale fixes both at once and
 * leaves the default tower looking exactly as it did: the thresholds become
 * "so many radii away" rather than "so many metres", so the whole ball fades
 * together and does it at a distance proportional to what it is describing.
 *
 * Anchored with the mask and the depth fade -- all three only scale alpha, so
 * they compose in any order.
 */
const RANGE_FADE_VARYINGS = [
  "varying float vRangeAlpha;",
  "uniform vec2 rangeFade;",
  "void main() {",
].join("\n");

/**
 * The anchor is kept, exactly as `applySurfaceVaryings` keeps it, so the two
 * patches that own this line still find it whichever order they run in.
 */
const RANGE_FADE_VERTEX = /* glsl */ `
	#include <project_vertex>
	vec4 rangeCentre = vec4( 0.0, 0.0, 0.0, 1.0 );
	float rangeScale = 1.0;
	#ifdef USE_BATCHING
		// The instance's own origin and its own size. The twenty-times scale the
		// sphere was baked with is inside the geometry, so what is left here is
		// the factor the actor's parameter added -- one for a default tower.
		rangeCentre = batchingMatrix * rangeCentre;
		rangeScale = max( length( batchingMatrix[ 0 ].xyz ), 1e-4 );
	#endif
	vRangeAlpha = 1.0 - smoothstep(
		rangeFade.x, rangeFade.y,
		length( ( modelViewMatrix * rangeCentre ).xyz ) / rangeScale
	);
`;

const RANGE_FADE_FRAGMENT = /* glsl */ `
	diffuseColor.a *= vRangeAlpha;
`;

/** Rewrite one material's stages to fade the whole readout out with distance. */
export function applyRangeFade(shader: { vertexShader: string; fragmentShader: string }): void {
  shader.vertexShader = shader.vertexShader
    .replace("void main() {", RANGE_FADE_VARYINGS)
    .replace(SURFACE_VERTEX_ANCHOR, RANGE_FADE_VERTEX);
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", RANGE_FADE_VARYINGS)
    .replace(SURFACE_OPACITY_ANCHOR, SURFACE_OPACITY_ANCHOR + RANGE_FADE_FRAGMENT);
}

/**
 * Rewrite one material's fragment stage to multiply in its opacity mask.
 *
 * The anchor is kept in the replacement so that a second patch aimed at it
 * still finds it. The mesh's own UV comes from `applyActorUv`, which the flame
 * volumes also ask for and which adds it at most once.
 */
export function applyOpacityMask(shader: { vertexShader: string; fragmentShader: string }, channel: "r" | "a"): void {
  applyActorUv(shader);
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", OPACITY_MASK_UNIFORMS)
    .replace(SURFACE_OPACITY_ANCHOR, SURFACE_OPACITY_ANCHOR + opacityMaskFragment(channel));
}

/**
 * Fade a surface out as it approaches whatever is behind it.
 *
 * Unreal's `DepthFade`, and the other half of a soft edge. A card is a flat
 * quad standing in a room, so wherever it passes through the floor it ends in a
 * perfectly straight line at the intersection -- the one artefact a mask cannot
 * help with, because in the card's own UV that line is nowhere in particular.
 * Comparing the fragment's distance from the camera against the opaque scene's
 * turns that line into a gradient over the distance the material asks for; the
 * wind tunnel asks for three metres.
 *
 * Both depths are read from `gl_FragCoord` rather than carried down from the
 * vertex stage. The conversion below is the same one three's `packing` chunk
 * spells `perspectiveDepthToViewZ`, written out because the chunk is not
 * included by every material this patches, and it is exact for this renderer:
 * nothing here enables a logarithmic depth buffer.
 *
 * Where nothing was drawn the depth buffer still holds its cleared one, which
 * converts to the far plane and leaves the fade at full strength -- which is
 * what a card against open sky should do.
 */
const DEPTH_FADE_UNIFORMS = /* glsl */ `
	uniform sampler2D sceneDepthMap;
	uniform vec2 sceneDepthRange;
	uniform vec2 sceneDepthSize;
	uniform float sceneDepthReady;
	uniform float depthFadeDistance;

	float actorViewZ( float depth ) {
		return ( sceneDepthRange.x * sceneDepthRange.y )
			/ ( ( sceneDepthRange.y - sceneDepthRange.x ) * depth - sceneDepthRange.y );
	}

	void main() {`;

const DEPTH_FADE_FRAGMENT = /* glsl */ `
	float actorSceneZ = actorViewZ( texture2D( sceneDepthMap, gl_FragCoord.xy / sceneDepthSize ).x );
	float actorFade = clamp( ( actorViewZ( gl_FragCoord.z ) - actorSceneZ ) / depthFadeDistance, 0.0, 1.0 );
	diffuseColor.a *= mix( 1.0, actorFade, sceneDepthReady );
`;

/** Rewrite one material's fragment stage to fade against the scene's depth. */
export function applyDepthFade(shader: { fragmentShader: string }): void {
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", DEPTH_FADE_UNIFORMS)
    .replace(SURFACE_OPACITY_ANCHOR, SURFACE_OPACITY_ANCHOR + DEPTH_FADE_FRAGMENT);
}

/**
 * Replay one emitter's second of life, in the vertex stage.
 *
 * Two kinds of emitter arrive here and they are not the same thing.
 *
 * An emitter whose `EmitterLoops` is zero is Cascade's "forever": it respawns
 * on a loop, so the curves the reader sampled are a period. The pickup's sphere
 * swells and dims, over and over, and `fract` is exactly right for it.
 *
 * Every other emitter fires a fixed number of times and stops -- and because
 * these are all burst spawns whose particles never expire (see
 * `ue_particle_system`), what is left afterwards is the *end* of the curve,
 * held. That is twenty-two of the map's twenty-five animated emitters, and
 * looping them was visible everywhere: a portal's frame fades up over a second
 * and then simply is, so replaying it sawtoothed the frame between nothing and
 * full and left it reading at about half brightness; its spawn flash fades to
 * zero and is gone, so replaying it hung two bright shards permanently over the
 * doorway that the game shows only at the moment it is placed.
 *
 * So a one-shot is not animated at all here: `animLife` is pinned to 1 and the
 * whole thing collapses to the constant its curves end on. That is also why
 * `needsAnimation` can go on ignoring these -- there is nothing to redraw.
 *
 * Size and spin act about the emitter's pivot rather than the world origin.
 * The particle's offset is baked into its geometry, so rotating the raw vertex
 * would swing the mesh around the actor instead of spinning it in place; the
 * pivot is the geometry's own centre, which the batch already knows.
 *
 * Colour is sampled here and handed to the fragment stage as a varying. It is
 * constant across a triangle in every one of these curves, and computing it
 * once per vertex rather than once per fragment is free.
 */
const ANIMATION_SAMPLES = 8;

const ANIMATION_UNIFORMS = /* glsl */ `
	uniform float animPeriod;
	uniform float animLoops;
	uniform vec3 animPivot;
	uniform vec3 animSpin;
	uniform vec3 animVelocity;
	uniform float animDrag;
	uniform float animSize[ ${ANIMATION_SAMPLES} ];
	uniform vec3 animColor[ ${ANIMATION_SAMPLES} ];
	uniform float animAlpha[ ${ANIMATION_SAMPLES} ];
	varying vec4 vAnimColor;

	vec3 animRotate( vec3 point, vec3 radians ) {
		vec3 s = sin( radians );
		vec3 c = cos( radians );
		point = vec3( point.x, point.y * c.x - point.z * s.x, point.y * s.x + point.z * c.x );
		point = vec3( point.x * c.y + point.z * s.y, point.y, -point.x * s.y + point.z * c.y );
		return vec3( point.x * c.z - point.y * s.z, point.x * s.z + point.y * c.z, point.z );
	}

	void main() {`;

const ANIMATION_VERTEX = /* glsl */ `
	#include <begin_vertex>
	float animLife = animLoops == 0.0 ? fract( uvTime / animPeriod ) : 1.0;
	float animSlot = animLife * float( ${ANIMATION_SAMPLES - 1} );
	int animLow = int( animSlot );
	int animHigh = min( animLow + 1, ${ANIMATION_SAMPLES - 1} );
	float animBlend = animSlot - float( animLow );
	float animElapsed = animLife * animPeriod;
	// Cascade's drag decays the velocity exponentially, so the distance covered
	// is its integral; with no drag that collapses to the straight line.
	float animTravel = animDrag > 0.0
		? ( 1.0 - exp( -animDrag * animElapsed ) ) / animDrag
		: animElapsed;
	vec3 animLocal = transformed - animPivot;
	animLocal *= mix( animSize[ animLow ], animSize[ animHigh ], animBlend );
	animLocal = animRotate( animLocal, radians( animSpin ) * animElapsed );
	transformed = animPivot + animLocal + animVelocity * animTravel;
	vAnimColor = vec4(
		mix( animColor[ animLow ], animColor[ animHigh ], animBlend ),
		mix( animAlpha[ animLow ], animAlpha[ animHigh ], animBlend )
	);
`;

const ANIMATION_FRAGMENT = /* glsl */ `
	vec4 diffuseColor = vec4( diffuse, opacity );
	diffuseColor *= vAnimColor;
`;

export const ANIMATION_VERTEX_ANCHOR = "#include <begin_vertex>";

/** Rewrite one material's stages to replay its emitter's curves. */
export function applyParticleAnimation(shader: { vertexShader: string; fragmentShader: string }): void {
  shader.vertexShader = shader.vertexShader
    .replace("void main() {", ANIMATION_UNIFORMS)
    .replace(ANIMATION_VERTEX_ANCHOR, ANIMATION_VERTEX);
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", "varying vec4 vAnimColor;\nvoid main() {")
    .replace(SILHOUETTE_FRAGMENT_ANCHOR, ANIMATION_FRAGMENT);
}

/**
 * The uniforms one animation needs, padded to the fixed sample count.
 *
 * A curve the reader did not find is published as an empty array and means
 * "leave this alone", which is a flat one -- so the absent case costs a
 * multiply by one rather than a second shader.
 */
function animationUniforms(animation: SurfaceAnimation, pivot: Vector3) {
  const flat = <T,>(curve: readonly T[], fill: T): T[] =>
    curve.length === ANIMATION_SAMPLES ? [...curve] : new Array(ANIMATION_SAMPLES).fill(fill);
  return {
    animPeriod: { value: animation.lifetime },
    // Zero is Cascade's "forever"; anything else settles on the curve's end.
    animLoops: { value: animation.loops },
    animPivot: { value: pivot.clone() },
    animSpin: { value: new Vector3(...animation.spin) },
    animVelocity: { value: new Vector3(...animation.velocity) },
    animDrag: { value: animation.drag },
    animSize: { value: flat(animation.sizeCurve, 1) },
    animAlpha: { value: flat(animation.alphaCurve, 1) },
    animColor: { value: flat(animation.colorCurve.map((rgb) => new Color(rgb[0], rgb[1], rgb[2])), new Color(1, 1, 1)) },
  };
}

function isAnimated(surface: ActorSurface): boolean {
  return surface.uvPan[0] !== 0 || surface.uvPan[1] !== 0;
}

// 中文：生成表面唯一 key，用于将相同表面归并到同一批次。
export function surfaceKeyForTiling(surface: ActorSurface, tileByInstanceScale: boolean): string {
  return [
    surface.mode,
    surface.opacity.toFixed(3),
    surface.alphaTest.toFixed(3),
    surface.twoSided ? "2" : "1",
    surface.unlit ? "u" : "l",
    surface.ugcBase ? JSON.stringify(surface.ugcBase) : "",
    surface.characterSilhouette ? "character-silhouette" : "surface",
    surface.blocksPlacement === false ? "effect" : "build-surface",
    surface.tint.map((channel) => channel.toFixed(3)).join(","),
    surface.uvTiling.map((axis) => axis.toFixed(3)).join(","),
    surface.uvPan.map((axis) => axis.toFixed(3)).join(","),
    tileByInstanceScale ? "cells" : "mesh",
    surface.diffuse,
    surface.normal,
    surface.orm,
    surface.ormPacking,
    // Two cards can share one mask map and be cut to different parts of it, so
    // everything that addresses it is part of what a batch is, exactly as the
    // colour map's tiling is.
    surface.mask,
    surface.maskChannel,
    surface.maskIntensity.toFixed(3),
    surface.maskTiling.map((axis) => axis.toFixed(3)).join(","),
    surface.maskOffset.map((axis) => axis.toFixed(3)).join(","),
    surface.maskPan.map((axis) => axis.toFixed(3)).join(","),
    surface.maskClamp.map((axis) => (axis ? "c" : "w")).join(","),
    surface.depthFade.toFixed(3),
    // Six hazard volumes share one mesh, one blend mode and one noise map, and
    // differ only in the ramp they run it through; without this they would land
    // in one batch and every one of them would come out the first one's colour.
    surface.flame === null ? "" : JSON.stringify(surface.flame),
    // Same reason, and the same cost of getting it wrong: the caustics map is
    // shared with the ground's water sheet, so the surface alone would not tell
    // one of these apart from anything else that samples it.
    surface.water === null ? "" : JSON.stringify(surface.water),
    surface.rangeFade === null ? "" : surface.rangeFade.join(","),
    // Two emitters can share a material and pulse to different curves, so the
    // curve is part of what a batch is; without this they would average.
    surface.animation === null ? "" : JSON.stringify(surface.animation),
  ].join("|");
}

/** The legacy/default batch key: a repeatable building surface. */
export function surfaceKey(surface: ActorSurface): string {
  return surfaceKeyForTiling(surface, true);
}

/**
 * The material one batch of actors shares.
 *
 * Actors carry the map's real paint colour per instance, so a lit material
 * stays white and lets `BatchedMesh.setColorAt` tint it. Leaving `vertexColors`
 * off is deliberate: three.js already defines USE_COLOR in the fragment stage
 * for batched colours, while turning it on would also enable the vertex-stage
 * `color` attribute that this geometry does not have and multiply every
 * instance to black.
 *
 * The blend mode is the material's own, read from the game's cooked material
 * instance rather than guessed from the item:
 *
 * - Masked is the one that cannot be approximated. Foliage is a handful of
 *   crossed quads whose shape lives entirely in the diffuse's alpha, so a plant
 *   drawn without `alphaTest` is a solid rectangle.
 * - Additive is what the pickups and flames use. Blending them normally at a
 *   translucent's opacity turns a glow into a grey pane.
 * - Opacity is per material as well: air walls set `AlphaScale` to 0.2 and
 *   dominate the map's translucent instances, but the glass, water and gravity
 *   fields around them do not, and were being dimmed to match.
 *
 * Blended surfaces do not write depth -- these volumes must not occlude the
 * structures they enclose -- while masked ones do, since they are cut out
 * rather than see-through.
 *
 * An unlit surface is drawn with `MeshBasicMaterial`, which is the shading
 * model the effects declare. The distinction is not cosmetic: shading a beam
 * puts a directional light's falloff across something the game outputs at a
 * constant brightness, and the tint that beam carries is routinely far above
 * white, which is the headroom the bloom pass turns back into light.
 * `Color.setRGB` writes the working colour space, which is linear, and
 * Unreal's parameter is linear too, so the value survives the trip unconverted.
 *
 * A lit surface is drawn with `MeshStandardMaterial`, because the game ships
 * the whole PBR set for it: seventy-three of the materials carry a tangent-space
 * normal map and a packed occlusion/roughness/metalness map alongside the
 * diffuse. `roughness` and `metalness` are left at one so the map alone decides
 * them -- three multiplies the constant by the sampled channel, and any other
 * constant would scale the authored values rather than honour them.
 */
// 中文：根据混合模式与贴图构建材质，并叠加雾/阴影/AO 等补丁。
export function createActorMaterial(
  surface: ActorSurface,
  textures: SurfaceTextures = {},
  pivot: Vector3 = new Vector3(),
  tileByInstanceScale = true,
): ActorMaterial {
  const map = textures.map ?? null;
  const normalMap = textures.normalMap ?? null;
  const orm = textures.orm ?? null;
  const effectiveUnlit = surface.unlit || surface.characterSilhouette;
  const ugcBase = !effectiveUnlit && surface.mode === "opaque"
    && surface.flame === null && surface.water === null && surface.animation === null
    ? surface.ugcBase ?? null
    : null;
  const settings = {
    color: new Color().setRGB(surface.tint[0], surface.tint[1], surface.tint[2]),
    vertexColors: false,
    map,
    side: surface.twoSided ? DoubleSide : FrontSide,
  };
  const material: ActorMaterial = effectiveUnlit
    ? new MeshBasicMaterial(settings)
    : new MeshStandardMaterial({
      ...settings,
      normalMap,
      // One texture in three slots; three samples R, G and B from it, which is
      // exactly how the map is packed.
      aoMap: orm,
      roughnessMap: orm,
      metalnessMap: orm,
      roughness: 1,
      metalness: orm ? 1 : 0,
    });
  if (surface.mode === "masked") material.alphaTest = surface.alphaTest;
  if (isBlended(surface.mode) && !surface.characterSilhouette) {
    material.transparent = true;
    material.opacity = surface.opacity;
    // Blended surfaces do not write depth -- these volumes must not occlude the
    // structures they enclose -- with one exception, below.
    material.depthWrite = false;
    if (surface.mode === "additive") material.blending = AdditiveBlending;
  }
  // These meshes are translucent in the cooked data but their colour maps are
  // fully opaque. Draw them as solid geometry so the nearest body surface owns
  // the pixel and ordinary transparent surfaces compose against their depth.
  if (surface.characterSilhouette) {
    material.transparent = false;
    material.opacity = 1;
    material.depthWrite = true;
  }
  if (isShapeless(surface) && !surface.rangeFade) {
    // A solid block of identical volumes should tint a pixel once, not once per
    // block. Writing depth and drawing front to back is what makes that true:
    // the nearest face lands, every face behind it fails the depth test. These
    // are the last thing drawn, so the depth they write cannot reject anything
    // else -- and they are the only surfaces it is safe for, because a flat
    // untextured tint is the one case where the layers behind the first carry
    // no information of their own.
    //
    // A range readout is excluded even though it is shapeless by the same test.
    // The rule is for the map's one-metre air walls, where the layers behind the
    // first say nothing; a twenty-metre ball fading out with distance would
    // instead write depth over everything translucent inside it, and go on doing
    // so after it had faded to nothing.
    material.depthWrite = true;
  }
  // BC5 keeps only two channels; the third has to be rebuilt in the shader.
  const twoChannelNormals = normalMap?.format === RED_GREEN_RGTC2_Format;
  const rotatedOrm = orm !== null && surface.ormPacking === "RMO";
  const animation = surface.animation;
  const mask = textures.mask ?? null;
  // The fade is a translucency effect. A surface that writes depth is either
  // opaque or one of the shapeless volumes, and neither has anything to fade
  // against that it has not already occluded.
  const depthFade = isBlended(surface.mode) && surface.depthFade > 0;
  // A hazard volume is shapeless too, and must not be weighted by how edge-on
  // it is: the game draws its inner cube as one flat colour at a constant
  // alpha, and the skirt around it is shaped by its ramp instead.
  //
  // A range readout is the same case and was missing from it. The silhouette
  // is right for a flat effect card -- a pane is a wisp seen face-on and a
  // bright streak seen edge-on -- and inverts a volume: 防御塔's ball came out
  // at 0.18 of its opacity everywhere the surface faced the camera and full
  // strength only along the rim, so what should read as a filled sphere read as
  // a thin outline with a hole in it. The bigger the ball the worse it got,
  // because more of it faces you.
  const silhouette = !map && isShapeless(surface) && surface.flame === null && surface.rangeFade === null;
  const flameShell = isFlameShell(surface.flame);
  const waterVolume = isWaterVolume(surface.water);
  const rangeFade = surface.rangeFade;
  const patches: string[] = [];
  const uniforms: Record<string, { value: unknown }> = {};
  if (ugcBase) {
    patches.push(ugcBase.emissive === null ? "ugc-base" : "ugc-base-alpha-emissive");
    Object.assign(uniforms, {
      ugcDyeColor: { value: new Vector3(...ugcBase.dyeColor) },
      ugcSelectionColor: { value: new Vector4(...ugcBase.selectionColor) },
    });
    if (ugcBase.emissive !== null) {
      Object.assign(uniforms, {
        ugcEmissiveColor: { value: new Vector4(...ugcBase.emissive.color) },
        ugcEmissiveIntensity: { value: ugcBase.emissive.intensity },
      });
    }
  }
  // A flame skirt builds its own coordinate because its tiling is the size of
  // a tile rather than a repeat count. It still measures the instance scale so
  // stretched hazard volumes keep a stable noise density; its raw mesh UV is
  // retained separately for the one-shot vertical falloff.
  const cellTiled = !flameShell && (
    map !== null || (!effectiveUnlit && (normalMap !== null || orm !== null))
  );
  if (cellTiled) {
    patches.push(tileByInstanceScale ? "tiling-cells" : "tiling-mesh");
    Object.assign(uniforms, {
      uvTiling: { value: new Vector2(surface.uvTiling[0], surface.uvTiling[1]) },
      uvPan: { value: new Vector2(surface.uvPan[0], surface.uvPan[1]) },
      uvTime,
    });
  }
  if (animation) {
    patches.push("anim");
    Object.assign(uniforms, animationUniforms(animation, pivot), { uvTime });
  } else if (silhouette) {
    patches.push("silhouette");
  }
  if (flameShell) {
    patches.push(tileByInstanceScale ? "flame-cells" : "flame-mesh");
    Object.assign(uniforms, flameUniforms(surface.flame!, uvTime));
  }
  if (waterVolume) {
    patches.push("water");
    Object.assign(uniforms, waterUniforms(surface.water!));
  }
  if (rangeFade) {
    patches.push("rangefade");
    Object.assign(uniforms, { rangeFade: { value: new Vector2(rangeFade[0], rangeFade[1]) } });
  }
  if (mask) {
    patches.push(`mask-${surface.maskChannel}`);
    Object.assign(uniforms, {
      maskMap: { value: mask },
      maskTiling: { value: new Vector2(surface.maskTiling[0], surface.maskTiling[1]) },
      maskOffset: { value: new Vector2(surface.maskOffset[0], surface.maskOffset[1]) },
      maskPan: { value: new Vector2(surface.maskPan[0], surface.maskPan[1]) },
      maskClamp: { value: new Vector2(surface.maskClamp[0] ? 1 : 0, surface.maskClamp[1] ? 1 : 0) },
      maskIntensity: { value: surface.maskIntensity },
      uvTime,
    });
  }
  if (depthFade) {
    patches.push("depthfade");
    Object.assign(uniforms, {
      sceneDepthMap,
      sceneDepthRange,
      sceneDepthSize,
      sceneDepthReady,
      depthFadeDistance: { value: surface.depthFade },
    });
  }
  if (twoChannelNormals) patches.push("bc5");
  if (rotatedOrm) patches.push("rmo");
  // Character silhouettes stay one flat team colour. Per-fragment height fog
  // would otherwise reintroduce facial and clothing relief through distance,
  // even after their lighting and normal response had been removed.
  const fogged = !surface.characterSilhouette;
  if (fogged) {
    patches.push("fog");
    Object.assign(uniforms, sceneFogUniforms.all);
  }
  const shadowed = !effectiveUnlit;
  if (shadowed) {
    patches.push("sun");
    Object.assign(uniforms, sunShadowUniforms, ambientOcclusionUniforms, reflectionRangeUniforms);
  }
  if (patches.length) {
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      if (cellTiled) shader.vertexShader = applyCellTiling(shader.vertexShader, tileByInstanceScale);
      if (animation) applyParticleAnimation(shader);
      else if (silhouette) applySilhouetteAlpha(shader);
      if (ugcBase) applyUGCBase(shader, ugcBase);
      // Order against the next two does not matter: the ramp is the only one of
      // the three that writes `diffuseColor.rgb`, and the mask and the fade
      // only scale its alpha, which commutes with the falloff this applies.
      if (flameShell) applyFlameShell(shader, tileByInstanceScale);
      if (waterVolume) applyWaterVolume(shader);
      if (rangeFade) applyRangeFade(shader);
      if (mask) applyOpacityMask(shader, surface.maskChannel);
      if (depthFade) applyDepthFade(shader);
      if (twoChannelNormals) shader.fragmentShader = applyTwoChannelNormals(shader.fragmentShader);
      if (rotatedOrm) shader.fragmentShader = applyRotatedOrmChannels(shader.fragmentShader);
      // Last, and in this order: the varyings both of these read are added
      // once whichever asks first, the occlusion belongs to the indirect
      // lighting the shadow does not touch, and the fog is applied to the lit
      // result, which the other two have to have finished with.
      applySurfaceVaryings(shader);
      if (shadowed) {
        applySunShadow(shader);
        applyAmbientOcclusion(shader);
        // After the occlusion, which is the other thing that scales the
        // indirect specular, and before the fog, which is applied to the sum.
        applyReflectionRange(shader);
      }
      if (fogged) applySurfaceFog(shader, surface.mode === "additive");
    };
    // Programs are reused across materials by cache key, and the stock key
    // knows nothing about `onBeforeCompile`; actor materials differ only in
    // which of these patches they carry, so the key names exactly those.
    material.customProgramCacheKey = () => `actors:${effectiveUnlit ? "unlit" : "lit"}:${patches.join("+")}`;
  }
  return material;
}

/**
 * Whether this batch has to be redrawn every frame.
 *
 * Scrolling colour/mask maps, flame noise and forever emitters all read the
 * shared clock. One-shot emitters are pinned to their final sample and stay
 * static; see `applyParticleAnimation`.
 */
// 中文：判断该表面是否依赖共享时钟而需每帧重绘。
export function needsAnimation(surface: ActorSurface): boolean {
  const scrollsMask = surface.mask !== "" && (surface.maskPan[0] !== 0 || surface.maskPan[1] !== 0);
  const scrollsFlame = isFlameShell(surface.flame)
    && (surface.flame!.pan[0] !== 0 || surface.flame!.pan[1] !== 0);
  const loopsEmitter = surface.animation?.loops === 0;
  return (isAnimated(surface) && surface.diffuse !== "") || scrollsMask || scrollsFlame || loopsEmitter;
}

/** Whether this surface reads the opaque scene's depth to fade against it. */
// 中文：判断该表面是否需要读取场景深度做淡出。
export function needsSceneDepth(surface: ActorSurface): boolean {
  return isBlended(surface.mode) && surface.depthFade > 0;
}
