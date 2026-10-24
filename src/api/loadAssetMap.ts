// 中文：加载 assets-v1.json，把烘焙的材质/网格描述整理成可渲染的表面参数。
import { requestJson } from "./client";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
import type { AssetMap, MeshPlacement, PartAnimation, PartFlame, PartUGCBase, PartWater } from "./contracts";

export const ASSET_MAP_URL = "/artifacts/assets-v1.json";

/** The shared placeholder box, used for any item with no resolved geometry. */
// 中文：无可用几何时统一使用的占位方块键。
export const PLACEHOLDER_ASSET_KEY = "";

/** How a part's own material wants the surface drawn. */
// 中文：表面混合方式，决定渲染顺序与是否遮挡实体。
export type SurfaceMode = "opaque" | "masked" | "translucent" | "additive";

/** Modes the renderer must draw after, and without occluding, solid geometry. */
// 中文：半透明与叠加模式需在实体之后绘制且不遮挡。
export function isBlended(mode: SurfaceMode): boolean {
  return mode === "translucent" || mode === "additive";
}

/** One drawable piece of an item: its geometry, how it blends, what it samples. */
// 中文：一个可绘制部件的几何、混合方式与采样贴图。
export interface AssetPart {
  assetKey: string;
  /**
   * The prefab component this part was built from, e.g. `PrefabSMComponent` or
   * `ParticleSystem_GEN_VARIABLE/ball_ground`.
   *
   * Carried because a Blueprint can scale one component of a prefab from one of
   * the actor's own parameters -- 防御塔's attack-range ring -- and the only way
   * to tell that part from the tower body is which component it came from.
   * Optional because the marker surfaces the renderer synthesises came from no
   * component at all.
   */
  component?: string;
  /**
   * Whether this drawable part is a surface the place tool may build against.
   *
   * False for particle/effect meshes: they remain visible and selectable as
   * part of their actor, but their often large transparent bounds must not turn
   * a wind tunnel, spring trail, or flight ring into a solid wall. Optional so
   * renderer-synthesised and older in-memory parts retain the safe solid
   * default.
   */
  blocksPlacement?: boolean;
  mode: SurfaceMode;
  /** Constant alpha the material scales by; 1 unless it sets one. */
  opacity: number;
  /** Masked surfaces only: the alpha below which the surface is cut away. */
  alphaTest: number;
  twoSided: boolean;
  /** Diffuse object path, or "" when the part has no readable texture. */
  diffuse: string;
  /** Tangent-space normal map path, or "" when the material ships none. */
  normal: string;
  /** Packed occlusion/roughness/metalness path, or "" when there is none. */
  orm: string;
  /** The channel order of that map: "ORM" or "RMO". */
  ormPacking: string;
  /** Colour multiplier, unclamped so an effect can exceed white and bloom. */
  tint: [number, number, number];
  /** Whether the surface is unlit and outputs its colour directly. */
  unlit: boolean;
  /** Missing only on renderer-synthesized surfaces such as placeholder cages. */
  ugcBase?: PartUGCBase | null;
  /** Whether this character mesh is drawn as a flat, solid-colour silhouette. */
  characterSilhouette: boolean;
  uvTiling: [number, number];
  /** Texture scroll in UV units per second; zero for a still surface. */
  uvPan: [number, number];
  /** Opacity mask object path, or "" when the material declares none. */
  mask: string;
  /** Whether that map carries the mask in its red channel or its alpha. */
  maskChannel: "r" | "a";
  maskIntensity: number;
  maskTiling: [number, number];
  maskOffset: [number, number];
  maskPan: [number, number];
  maskClamp: [boolean, boolean];
  /** Scene units of depth the surface fades in over; zero for no fade. */
  depthFade: number;
  /** `M_UGC_Flame`'s own terms, or null for every other surface. */
  flame: SurfaceFlame | null;
  /** `M_UGC_Water`'s own terms, or null for every other surface. */
  water: SurfaceWater | null;
  /**
   * Scene metres over which this surface fades out as the camera pulls away,
   * as `[full, gone]`; null for everything that is simply drawn.
   *
   * A viewer affordance rather than anything the game does -- see
   * `RANGE_SPHERE_MESH`.
   */
  rangeFade: [number, number] | null;
  /** The emitter's loop, in scene axes, or null for a still surface. */
  animation: SurfaceAnimation | null;
}

/**
 * A hazard volume's ramp and falloff, validated and in the renderer's units.
 *
 * `ramp` is empty on the flat inner cube, which is the whole difference between
 * the two halves of the prefab: a skirt draws the ramp, a cube draws one colour
 * at one alpha. Everything else about the family -- the scrolling noise, the
 * additive blend, the two-sided skirt -- is an ordinary surface and is already
 * carried by the fields above.
 */
// 中文：危险体表面（M_UGC_Flame）的色带、渐变与流动参数。
export interface SurfaceFlame {
  ramp: [number, number, number][];
  /** Scale then offset, applied to the mesh's own V. */
  gradient: [number, number];
  /** UV units one tile of the noise spans; the UV is divided by it. */
  tiling: [number, number];
  /** UV units a second the noise drifts, before the tile divides. */
  pan: [number, number];
  /** Exponent the noise is raised to before it drives the ramp; one is flat. */
  contrast: number;
}

/**
 * 禁弦块's colour, its caustics as light, and how far they tile.
 *
 * The surface's `diffuse` is the caustics map, which is the one place in this
 * artifact where that field does not mean "what this looks like". It is left
 * there rather than moved because it is what makes the texture library bake it
 * and the batch bind it; the shader reads `water` and knows better.
 */
// 中文：水面表面（M_UGC_Water）的颜色、焦散与平铺参数。
export interface SurfaceWater {
  color: [number, number, number];
  wave: [number, number, number];
  /** Scene units of world per repeat, projected onto the horizontal plane. */
  tileMetres: number;
}

/** `PartAnimation` with its spin and velocity moved into the scene's axes. */
// 中文：已转换到场景坐标系的粒子动画参数。
export interface SurfaceAnimation {
  lifetime: number;
  /**
   * Cascade's `EmitterLoops`: zero is "forever", anything else fires that many
   * times and stops.
   *
   * Twenty-two of the map's twenty-five animated emitters are one-shots, and
   * treating them as loops is what made every marker and portal flicker: see
   * `applyParticleAnimation`.
   */
  loops: number;
  colorCurve: [number, number, number][];
  alphaCurve: number[];
  sizeCurve: number[];
  /** Degrees per second about the scene's axes. */
  spin: [number, number, number];
  /** Scene units per second. */
  velocity: [number, number, number];
  drag: number;
}

/**
 * Move an Unreal vector into the scene's axes.
 *
 * The published transforms are Unreal's, in centimetres, and the mesh baker
 * converts geometry as it bakes it -- so a velocity, which is not geometry,
 * arrives here still in Unreal's frame and has to make the same trip. The basis
 * is the one in `tools/map_baker/coordinate_system.py`: X mirrors, and Y and Z
 * trade places.
 */
// 中文：Unreal 厘米到场景米的比例。
const CENTIMETRES_TO_SCENE = 0.01;

// 中文：把 Unreal 速度向量转换到场景轴向并换算单位。
function unrealVelocityToScene(velocity: readonly number[]): [number, number, number] {
  return [-velocity[0] * CENTIMETRES_TO_SCENE, velocity[2] * CENTIMETRES_TO_SCENE, -velocity[1] * CENTIMETRES_TO_SCENE];
}

/**
 * The same trip for an angular velocity, which is a pseudovector.
 *
 * The basis change is a mirror, and a mirror negates a pseudovector on top of
 * rotating it -- a spin that reads clockwise in a left-handed frame reads
 * clockwise in a right-handed one only if the sign is flipped back. Skipping
 * that leaves every spinning effect turning the wrong way.
 */
// 中文：角速度是赝向量，镜像坐标时需额外取反。
function unrealSpinToScene(spin: readonly number[]): [number, number, number] {
  return [spin[0], -spin[2], spin[1]];
}

// 中文：校验并转换粒子动画，寿命无效时视为静止。
function animationOf(animation: PartAnimation | null | undefined): SurfaceAnimation | null {
  if (!animation || !(animation.lifetime > 0)) return null;
  const curve = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
  return {
    lifetime: animation.lifetime,
    loops: Number.isInteger(animation.loops) ? Number(animation.loops) : 0,
    colorCurve: curve<[number, number, number]>(animation.colorCurve),
    alphaCurve: curve<number>(animation.alphaCurve),
    sizeCurve: curve<number>(animation.sizeCurve),
    spin: unrealSpinToScene(animation.spin ?? [0, 0, 0]),
    velocity: unrealVelocityToScene(animation.velocity ?? [0, 0, 0]),
    drag: Number.isFinite(animation.drag) ? animation.drag : 0,
  };
}


// 中文：ItemID 到可绘制部件列表的查找表。
export interface AssetLookup {
  /**
   * The parts to draw per ItemID.
   *
   * An item is a prefab: a damage zone pairs an additive trigger volume with a
   * translucent emitter, so parts are kept separate rather than merged into one
   * geometry that could only carry a single blend mode. An empty list means the
   * item has no readable geometry and falls back to the placeholder box.
   */
  partsByItemId: Map<number, AssetPart[]>;
}

/**
 * Unreal's blend modes, reduced to what a viewer can actually draw.
 *
 * `BLEND_AlphaComposite` differs from `BLEND_Translucent` only in expecting
 * premultiplied alpha, which these cooked textures do not use, so the two
 * collapse. Anything unrecognised is drawn solid: a surface in the wrong place
 * is easier to see and to report than one that silently vanished.
 */
// 中文：Unreal 混合模式到查看器可用模式的映射。
const SURFACE_MODES: Record<string, SurfaceMode> = {
  BLEND_Opaque: "opaque",
  BLEND_Masked: "masked",
  BLEND_Translucent: "translucent",
  BLEND_AlphaComposite: "translucent",
  BLEND_Additive: "additive",
};

/** Unreal's own default `OpacityMaskClipValue`, for an artifact that omits it. */
// 中文：烘焙产物缺省时的遮罩裁剪阈值。
const DEFAULT_ALPHA_TEST = 0.3333;

const WHITE: [number, number, number] = [1, 1, 1];

/**
 * Fit an authored HDR colour into what a fixed exposure can show.
 *
 * The effects are authored far above white -- the round-start ring at
 * `(3, 36, 200)`, the flying ring's trail at `(50, 28, 0)`, the candle at
 * `(20, 7, 1)` -- and in the game those survive because the frame is graded
 * through auto-exposure before it is tone mapped. This viewer has a fixed
 * exposure, and under an additive blend a colour of two hundred saturates every
 * texel above half a percent: the portal's soft disc becomes a hard white
 * ellipse, and thirty of them become fog. Clamping to white instead throws away
 * the ordering that makes one marker read as brighter than another.
 *
 * So the value is compressed rather than clipped, one stop of headroom per
 * e-fold above white: 2 becomes 1.7, 10 becomes 3.3, 200 becomes 6.3. Ordering
 * survives, the brightest emissives still cross the bloom threshold by a wide
 * margin, and nothing lands far enough above white to flatten its own texture.
 *
 * The compression is on the brightest channel, with the others carried along by
 * the same factor. Compressing each channel on its own would pull every strong
 * colour towards grey, which costs exactly the hue that tells a red damage zone
 * from a blue checkpoint.
 */
// 中文：压缩高于白色的 HDR 颜色，保留亮度次序同时避免过曝。
export function compressHighlight(rgb: [number, number, number]): [number, number, number] {
  const peak = Math.max(rgb[0], rgb[1], rgb[2]);
  if (!(peak > 1)) return rgb;
  const scale = (1 + Math.log(peak)) / peak;
  return [rgb[0] * scale, rgb[1] * scale, rgb[2] * scale];
}

/**
 * How solid a blended surface with no texture and no mask is allowed to be.
 *
 * A translucent material draws its shape out of its diffuse's alpha or out of
 * its opacity mask, so one whose maps this reader could not resolve is being
 * asked to cover its whole mesh at whatever constant opacity it declares. For
 * the volume previews -- the damage zone's inner box, the round's partition
 * wall -- that turns a see-through marker into a solid block of colour, and for
 * the defence tower's range sphere, whose material samples a map from inside the
 * shader graph and exposes no texture parameter at all, it turns a soft dome
 * into an opaque white ball twenty metres across. None of them is meant to hide
 * what it encloses, so the constant is capped rather than trusted.
 */
// 中文：无贴图半透明表面的不透明度上限，避免透明标记变成实心块。
const UNTEXTURED_BLEND_CEILING = 0.4;

/** What `M_UGC_Water` tiles its caustics over when a part states nothing. */
// 中文：水面材质未给出时的默认平铺米数。
const DEFAULT_WATER_TILE = 4;

/**
 * The twenty-metre ball 防御塔 wears to show how far it shoots.
 *
 * Two of them, concentric, on a sphere mesh scaled twenty times -- and unlike
 * every other translucent surface in the map they are not a thing in the world,
 * they are a readout about the actor at their centre. Left as they were, a
 * couple of towers wall the map off: the screenshot that prompted this had two
 * cream balls covering most of the frame with the building somewhere inside.
 *
 * Recognised by the mesh rather than by size, because size does not separate
 * them from anything: the wind tunnel's card is twenty metres too and the round's
 * partition wall is thirty-one, and both are surfaces a builder needs to see
 * from across the map. What makes these different is that they are a closed
 * sphere drawn around their own actor, and this mesh is the map's only one.
 */
// 中文：防御塔攻击范围球的网格名，按网格而非尺寸识别。
const RANGE_SPHERE_MESH = "SM_Sphere_1M_60x32";
/**
 * Full strength within the first distance, gone by the second -- in radii.
 *
 * Quoted in scene metres because the sphere is baked at a radius of ten and the
 * shader divides the camera's distance by the instance's own scale, so these
 * read as "at its own edge" and "a shade under three radii out". That is what
 * keeps the readout proportional to what it is describing: a tower set to sixty
 * metres is legible from sixty, and one set to ten is not still walling off the
 * map from a hundred.
 *
 * Measured to the ball's centre, so the whole thing fades together. Per
 * fragment -- what this was -- meant a large ball showed only the cap nearest
 * the camera, because its far side is past the threshold before its near side
 * has reached it.
 */
// 中文：范围球的淡出区间，以自身半径为界。
const RANGE_FADE: [number, number] = [10, 28];
/**
 * How solid one is allowed to be at its brightest.
 *
 * Below `UNTEXTURED_BLEND_CEILING`, which is already a cap rather than a read
 * value: a readout should be legible through, and two of these overlap wherever
 * a builder puts two towers near each other.
 */
// 中文：范围球最亮时允许的不透明度，保持通透可读。
const RANGE_VOLUME_OPACITY = 0.22;

/** Character meshes authored as flat team-colour silhouettes. */
// 中文：以纯色剪影绘制的角色网格。
const CHARACTER_SILHOUETTE_MESHES = new Set([
  "/Game/PaperMan/Effects/Meshes/MS_KokonaShiki_S206.MS_KokonaShiki_S206",
  "/Game/PaperMan/Effects/Meshes/SM_Kanami_WZ_001.SM_Kanami_WZ_001",
]);

/**
 * Effect-only prefabs whose baked mesh does not carry an Effects-tree signal.
 *
 * Item 86's catalog description explicitly says `无碰撞`, but its one visible
 * ring is an ordinary opaque SceneAssets mesh with no particle source. Keep the
 * exception on the stable item id rather than exempting that mesh everywhere it
 * might be reused by a genuinely physical prefab.
 */
// 中文：仅含特效、不应作为可搭建表面的物品 ID。
const NON_BLOCKING_PLACEMENT_ITEM_IDS = new Set([86]);

// 中文：安全读取二元数值数组，非法时用默认值。
function pair(value: unknown, fallback: [number, number]): [number, number] {
  return Array.isArray(value) && value.length >= 2 && value.slice(0, 2).every((part) => Number.isFinite(part))
    ? [Number(value[0]), Number(value[1])]
    : fallback;
}

/** One linear RGB triple, or null for anything that is not three numbers. */
// 中文：安全读取三元数值数组，非法时返回 null。
function triple(value: unknown): [number, number, number] | null {
  return Array.isArray(value) && value.length >= 3 && value.slice(0, 3).every((part) => Number.isFinite(part))
    ? [Number(value[0]), Number(value[1]), Number(value[2])]
    : null;
}

/**
 * Whether a part's colour multiplier can be honoured.
 *
 * An unlit material has no shading stage, so its base colour parameter *is*
 * what it draws and applying it is exact. A lit one feeds the same parameter
 * into a graph this viewer does not reproduce, where it may not be a base
 * colour at all -- the glass sets its own to black, which is right for a
 * surface that is nearly all reflection and would erase the pane here. So a
 * lit part keeps white and lets the diffuse and the actor's paint speak.
 */
// 中文：仅无光照材质应用染色，其他保持白色，由贴图与玩家颜色决定。
function tintOf(part: MeshPlacement, unlit: boolean): [number, number, number] {
  const tint = part.tint;
  if (!unlit || !Array.isArray(tint) || tint.length < 3 || !tint.slice(0, 3).every((part) => Number.isFinite(part))) {
    return WHITE;
  }
  return compressHighlight([Number(tint[0]), Number(tint[1]), Number(tint[2])]);
}

/**
 * Read one hazard volume's terms, or null for every other surface.
 *
 * A ramp is all three stops or none: two stops is not a shorter gradient, it is
 * an artifact the baker did not write, and drawing the skirt with whatever came
 * back would put a hole in the middle of the block. The gradient is allowed
 * through unvalidated beyond being finite, because `[0, 0]` is exactly what the
 * flat inner cube publishes and means "no falloff".
 */
// 中文：校验并转换火焰（危险体）材质参数，色带不完整时置空。
function flameOf(flame: PartFlame | null | undefined): SurfaceFlame | null {
  if (!flame) return null;
  const stops = (Array.isArray(flame.ramp) ? flame.ramp : []).map(triple);
  const usable = stops.length === 3 && stops.every((stop) => stop !== null);
  return {
    // Compressed like every other authored colour on an unlit surface: these
    // are added rather than blended, and this viewer's exposure is fixed.
    ramp: usable ? stops.map((stop) => compressHighlight(stop!)) : [],
    gradient: pair(flame.gradient, [0, 0]),
    // A tile of zero would divide the UV by nothing and put a NaN through the
    // whole batch; one leaves the noise at its own size.
    tiling: pair(flame.tiling, [1, 1]).map((axis) => axis || 1) as [number, number],
    pan: pair(flame.pan, [0, 0]),
    contrast: Number.isFinite(flame.contrast) && flame.contrast > 0 ? Number(flame.contrast) : 1,
  };
}

/**
 * Read 禁弦块's terms, or null for every other surface.
 *
 * A colour is required and the caustics are not: a viewer whose texture library
 * did not load still draws the block as the flat mint volume it mostly is,
 * which is far closer than the alternative. A tiling of zero would collapse the
 * map to one texel, so it falls back to the master's own four metres.
 */
// 中文：校验并转换水面材质参数，缺少颜色时视为普通表面。
function waterOf(water: PartWater | null | undefined): SurfaceWater | null {
  const colour = triple(water?.color);
  if (!water || !colour) return null;
  return {
    color: colour,
    // Compressed like every other authored colour on an unlit surface. The
    // ripples are `(1.63, 2.0, 1.84)`, which is the game saying they are light.
    wave: compressHighlight(triple(water.wave) ?? WHITE),
    tileMetres: Number.isFinite(water.tileMetres) && water.tileMetres > 0 ? Number(water.tileMetres) : DEFAULT_WATER_TILE,
  };
}

function ugcBaseOf(value: PartUGCBase | null): PartUGCBase | null {
  if (value === null) return null;
  const validVector = (vector: unknown, size: number): vector is number[] =>
    Array.isArray(vector) && vector.length === size && vector.every(Number.isFinite);
  if (!value || value.dyeMask !== "orm-alpha"
    || !validVector(value.dyeColor, 3)
    || !validVector(value.selectionColor, 4)
    || (value.emissive !== null && (!value.emissive
      || !validVector(value.emissive.color, 4)
      || !Number.isFinite(value.emissive.intensity)))) {
    throw new Error("Invalid M_UGCBase material metadata");
  }
  return {
    dyeColor: [...value.dyeColor],
    dyeMask: "orm-alpha",
    selectionColor: [...value.selectionColor],
    emissive: value.emissive === null ? null : {
      color: [...value.emissive.color],
      intensity: value.emissive.intensity,
    },
  };
}

// 中文：把一个烘焙网格放置条目转换成渲染用的表面部件。
function surfaceOf(part: MeshPlacement, itemId: number): AssetPart {
  const mode = SURFACE_MODES[part.blendMode] ?? "opaque";
  const unlit = part.unlit === true;
  const characterSilhouette = CHARACTER_SILHOUETTE_MESHES.has(part.mesh);
  const diffuse = typeof part.diffuse === "string" ? part.diffuse : "";
  const mask = typeof part.mask === "string" ? part.mask : "";
  // The alpha channel of the tint is the emitter's own, and multiplies the
  // material's `AlphaScale` exactly as Cascade multiplies the two.
  const alpha = Array.isArray(part.tint) && Number.isFinite(part.tint[3]) ? Number(part.tint[3]) : 1;
  const opacity = (Number.isFinite(part.opacity) ? part.opacity : 1) * (unlit ? alpha : 1);
  const flame = flameOf(part.flame);
  const water = waterOf(part.water);
  // The asset key leads with the mesh it was built from, which is the only
  // thing that tells a range readout from a surface in the world.
  const rangeVolume = isBlended(mode) && part.assetKey.includes(RANGE_SPHERE_MESH);
  // Particle placements say so directly through `source`. A few effects (most
  // notably the new flight ring) are authored as ordinary mesh components,
  // but their meshes still live in the game's Effects tree. Both are visual
  // descriptions of an actor rather than solid build surfaces.
  const effectPart = NON_BLOCKING_PLACEMENT_ITEM_IDS.has(itemId)
    || (typeof part.source === "string" && part.source !== "")
    || (typeof part.mesh === "string" && part.mesh.startsWith("/Game/PaperMan/Effects/"));
  return {
    assetKey: part.assetKey,
    component: typeof part.component === "string" ? part.component : undefined,
    blocksPlacement: !effectPart && !rangeVolume,
    mode,
    // The ceiling is for a surface whose maps this reader could not resolve. A
    // hazard volume has none to resolve: its inner cube is a flat colour and
    // the 0.5 -- 0.1 for 隐身区域 -- is read off the material, not guessed at.
    opacity: rangeVolume
      ? Math.min(opacity, RANGE_VOLUME_OPACITY)
      : !diffuse && !mask && !flame && isBlended(mode) ? Math.min(opacity, UNTEXTURED_BLEND_CEILING) : opacity,
    alphaTest: mode === "masked" ? (Number.isFinite(part.opacityMaskClipValue) ? part.opacityMaskClipValue : DEFAULT_ALPHA_TEST) : 0,
    twoSided: part.twoSided === true,
    diffuse,
    normal: typeof part.normal === "string" ? part.normal : "",
    orm: typeof part.orm === "string" ? part.orm : "",
    ormPacking: part.ormPacking === "RMO" ? "RMO" : "ORM",
    tint: tintOf(part, unlit),
    unlit,
    ugcBase: ugcBaseOf(part.ugcBase),
    characterSilhouette,
    uvTiling: pair(part.uvTiling, [1, 1]),
    uvPan: pair(part.uvPan, [0, 0]),
    mask,
    maskChannel: part.maskChannel === "a" ? "a" : "r",
    maskIntensity: Number.isFinite(part.maskIntensity) ? Number(part.maskIntensity) : 1,
    maskTiling: pair(part.maskTiling, [1, 1]),
    maskOffset: pair(part.maskOffset, [0, 0]),
    maskPan: pair(part.maskPan, [0, 0]),
    maskClamp: [
      Array.isArray(part.maskClamp) && part.maskClamp[0] === true,
      Array.isArray(part.maskClamp) && part.maskClamp[1] === true,
    ],
    // Published in Unreal centimetres, like every other distance in the
    // artifact; the fade is compared against view depths in scene units.
    depthFade: Number.isFinite(part.depthFade) ? Math.max(0, Number(part.depthFade)) * CENTIMETRES_TO_SCENE : 0,
    flame,
    water,
    rangeFade: rangeVolume ? [...RANGE_FADE] : null,
    animation: animationOf(part.animation),
  };
}

// 中文：按 ItemID 汇总所有可绘制部件，忽略占位键。
export function buildAssetLookup(map: AssetMap): AssetLookup {
  if (map?.schemaVersion !== 10) {
    throw new Error("Unsupported asset map schema: expected schemaVersion 10");
  }
  const partsByItemId = new Map<number, AssetPart[]>();
  for (const item of map.items) {
    if (!Number.isInteger(item.id)) continue;
    const parts = Array.isArray(item.parts) ? item.parts : [];
    partsByItemId.set(
      item.id,
      parts
        .filter((part) => typeof part?.assetKey === "string" && part.assetKey !== PLACEHOLDER_ASSET_KEY)
        .map((part) => surfaceOf(part, item.id)),
    );
  }
  return { partsByItemId };
}

/**
 * Load the ItemID to asset map.
 *
 * Geometry keys are derived once in `tools/ugc_asset_map` and published rather
 * than recomputed here: the baked library is keyed by the same strings, and two
 * independent derivations would be free to drift apart.
 *
 * Like the item catalog this is extracted game data, so a viewer without it is
 * supported: every item then falls back to the placeholder box. It must never
 * fail a scene load.
 */
// 中文：加载资源映射；缺失时全部回退到占位方块，绝不阻断场景加载。
export async function loadAssetMap(signal?: AbortSignal): Promise<ArtifactResult<AssetLookup>> {
  try {
    const map = await requestJson<AssetMap>(ASSET_MAP_URL, REVALIDATE, signal);
    if (map?.schemaVersion !== 10) return invalid(versionMismatch("资源映射", map, 10, "assets"));
    if (!Array.isArray(map.items)) {
      return invalid("资源映射缺少 items 字段，请重新运行 python -m tools.map_baker assets");
    }
    return loaded(buildAssetLookup(map));
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "资源映射");
  }
}
