// 中文：禁弦块水面：在世界水平面投影焦散贴图并叠加波纹光。
import { Color } from "three";
import type { SurfaceWater } from "../../api/loadAssetMap";

/**
 * 禁弦块, the block that bullets pass through and 弦化 does not.
 *
 * One cube of `SM_TileType0` wearing `MI_Envi_UGC_Water_01`, which descends
 * from `M_UGC_Water` -- the same shader the ground presets lay over a whole map
 * as 水面, wrapped round a single cell. `scene/EnvironmentLayer.buildWater`
 * draws the sheet version, and the two agree on the one fact that matters:
 * `T_Water_Caustics_03_C` is bright ripples on black and `WaveColor` is
 * authored above white, so the ripples are *light on* the surface, not the
 * surface's own colour.
 *
 * The sheet can say that with two meshes -- a flat coloured plane and an
 * additive one lifted a hair above it -- because it is one plane in the scene.
 * A block cannot: it is one instance among however many a builder placed, all
 * sharing a batch and a material. So the same sum is done in the fragment,
 * which is cheaper anyway and is what the game's own material does.
 *
 * Getting this wrong is not subtle. Bound as a colour map and multiplied in,
 * the caustics turn 禁弦块 into an opaque near-black cube veined with dark red,
 * against the pale mint volume the game draws -- which is exactly what shipped
 * until this existed, because `ue_material`'s last-resort guess at a diffuse is
 * "a parameter whose name ends in Texture", and `FlowWaveTexture` answers it.
 */

/**
 * Where the caustics are sampled, and why it is not the mesh's UV.
 *
 * `BaseTex UV Tiling` is a single scalar of 400 -- four metres -- which only
 * makes sense as world units: four hundred repeats across a one-metre face
 * would be a solid grey. It is a projection onto the world's horizontal plane,
 * and that is what makes a raft of these blocks read as one body of water
 * rather than as the same pattern stamped once per cell.
 *
 * On a vertical face the projection is constant down the face, which is the
 * game's own behaviour and reads correctly: the caustics belong to the top
 * surface, and the sides are near enough a flat colour. `vSurfaceWorld` comes
 * from `applySurfaceVaryings`, which every actor material already applies, and
 * which is careful to take the position through the batching matrix -- without
 * that every instance would sample the caustics at the world origin and a whole
 * raft would wear one identical texel.
 */
const WATER_UNIFORMS = /* glsl */ `
	uniform vec3 waterColor;
	uniform vec3 waterWave;
	uniform float waterTile;
	void main() {`;

/**
 * Guarded on `USE_MAP` for the same reason the flame's ramp is: without the
 * baked texture library there is no `map` sampler declared, and a viewer that
 * loses its textures should lose the ripples, not the block.
 */
const WATER_FRAGMENT = /* glsl */ `
	vec3 waterCaustics = vec3( 0.0 );
	#ifdef USE_MAP
		waterCaustics = texture2D( map, vSurfaceWorld.xz / waterTile ).rgb;
	#endif
	diffuseColor.rgb = waterColor + waterWave * waterCaustics;
`;

export const WATER_FRAGMENT_ANCHOR = "#include <alphamap_fragment>";

/** Whether this surface is one of `M_UGC_Water`'s. */
// 中文：是否为水面材质。
export function isWaterVolume(water: SurfaceWater | null): boolean {
  return water !== null;
}

/** Rewrite one material's fragment stage to draw water rather than caustics. */
// 中文：注入水面着色：焦散作为叠加光而非漫反射贴图。
export function applyWaterVolume(shader: { fragmentShader: string }): void {
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", WATER_UNIFORMS)
    .replace(WATER_FRAGMENT_ANCHOR, WATER_FRAGMENT_ANCHOR + WATER_FRAGMENT);
}

/**
 * The uniforms one water surface needs.
 *
 * The tiling is one scalar rather than a pair because the material states one
 * number for both axes; inventing a second would be a parameter the game does
 * not have.
 */
// 中文：生成水色、波纹色与世界平铺尺寸 uniform。
export function waterUniforms(water: SurfaceWater): Record<string, { value: unknown }> {
  return {
    waterColor: { value: new Color().setRGB(water.color[0], water.color[1], water.color[2]) },
    waterWave: { value: new Color().setRGB(water.wave[0], water.wave[1], water.wave[2]) },
    waterTile: { value: water.tileMetres },
  };
}
