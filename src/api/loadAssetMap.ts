import { requestJson } from "./client";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
import type { AssetMap, MeshPlacement, PartAnimation } from "./contracts";

export const ASSET_MAP_URL = "/artifacts/assets-v1.json";

/** The shared placeholder box, used for any item with no resolved geometry. */
export const PLACEHOLDER_ASSET_KEY = "";

/** How a part's own material wants the surface drawn. */
export type SurfaceMode = "opaque" | "masked" | "translucent" | "additive";

/** Modes the renderer must draw after, and without occluding, solid geometry. */
export function isBlended(mode: SurfaceMode): boolean {
  return mode === "translucent" || mode === "additive";
}

/** One drawable piece of an item: its geometry, how it blends, what it samples. */
export interface AssetPart {
  assetKey: string;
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
  /** The emitter's loop, in scene axes, or null for a still surface. */
  animation: SurfaceAnimation | null;
}

/** `PartAnimation` with its spin and velocity moved into the scene's axes. */
export interface SurfaceAnimation {
  lifetime: number;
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
const CENTIMETRES_TO_SCENE = 0.01;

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
function unrealSpinToScene(spin: readonly number[]): [number, number, number] {
  return [spin[0], -spin[2], spin[1]];
}

function animationOf(animation: PartAnimation | null | undefined): SurfaceAnimation | null {
  if (!animation || !(animation.lifetime > 0)) return null;
  const curve = <T,>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);
  return {
    lifetime: animation.lifetime,
    colorCurve: curve<[number, number, number]>(animation.colorCurve),
    alphaCurve: curve<number>(animation.alphaCurve),
    sizeCurve: curve<number>(animation.sizeCurve),
    spin: unrealSpinToScene(animation.spin ?? [0, 0, 0]),
    velocity: unrealVelocityToScene(animation.velocity ?? [0, 0, 0]),
    drag: Number.isFinite(animation.drag) ? animation.drag : 0,
  };
}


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
const SURFACE_MODES: Record<string, SurfaceMode> = {
  BLEND_Opaque: "opaque",
  BLEND_Masked: "masked",
  BLEND_Translucent: "translucent",
  BLEND_AlphaComposite: "translucent",
  BLEND_Additive: "additive",
};

/** Unreal's own default `OpacityMaskClipValue`, for an artifact that omits it. */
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
const UNTEXTURED_BLEND_CEILING = 0.4;

function pair(value: unknown, fallback: [number, number]): [number, number] {
  return Array.isArray(value) && value.length >= 2 && value.slice(0, 2).every((part) => Number.isFinite(part))
    ? [Number(value[0]), Number(value[1])]
    : fallback;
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
function tintOf(part: MeshPlacement, unlit: boolean): [number, number, number] {
  const tint = part.tint;
  if (!unlit || !Array.isArray(tint) || tint.length < 3 || !tint.slice(0, 3).every((part) => Number.isFinite(part))) {
    return WHITE;
  }
  return compressHighlight([Number(tint[0]), Number(tint[1]), Number(tint[2])]);
}

function surfaceOf(part: MeshPlacement): AssetPart {
  const mode = SURFACE_MODES[part.blendMode] ?? "opaque";
  const unlit = part.unlit === true;
  const diffuse = typeof part.diffuse === "string" ? part.diffuse : "";
  const mask = typeof part.mask === "string" ? part.mask : "";
  // The alpha channel of the tint is the emitter's own, and multiplies the
  // material's `AlphaScale` exactly as Cascade multiplies the two.
  const alpha = Array.isArray(part.tint) && Number.isFinite(part.tint[3]) ? Number(part.tint[3]) : 1;
  const opacity = (Number.isFinite(part.opacity) ? part.opacity : 1) * (unlit ? alpha : 1);
  return {
    assetKey: part.assetKey,
    mode,
    opacity: !diffuse && !mask && isBlended(mode) ? Math.min(opacity, UNTEXTURED_BLEND_CEILING) : opacity,
    alphaTest: mode === "masked" ? (Number.isFinite(part.opacityMaskClipValue) ? part.opacityMaskClipValue : DEFAULT_ALPHA_TEST) : 0,
    twoSided: part.twoSided === true,
    diffuse,
    normal: typeof part.normal === "string" ? part.normal : "",
    orm: typeof part.orm === "string" ? part.orm : "",
    ormPacking: part.ormPacking === "RMO" ? "RMO" : "ORM",
    tint: tintOf(part, unlit),
    unlit,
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
    animation: animationOf(part.animation),
  };
}

export function buildAssetLookup(map: AssetMap): AssetLookup {
  const partsByItemId = new Map<number, AssetPart[]>();
  for (const item of map.items) {
    if (!Number.isInteger(item.id)) continue;
    const parts = Array.isArray(item.parts) ? item.parts : [];
    partsByItemId.set(
      item.id,
      parts
        .filter((part) => typeof part?.assetKey === "string" && part.assetKey !== PLACEHOLDER_ASSET_KEY)
        .map(surfaceOf),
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
export async function loadAssetMap(signal?: AbortSignal): Promise<ArtifactResult<AssetLookup>> {
  try {
    const map = await requestJson<AssetMap>(ASSET_MAP_URL, REVALIDATE, signal);
    if (map?.schemaVersion !== 5) return invalid(versionMismatch("资源映射", map, 5, "assets"));
    if (!Array.isArray(map.items)) {
      return invalid("资源映射缺少 items 字段，请重新运行 python -m tools.map_baker assets");
    }
    return loaded(buildAssetLookup(map));
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "资源映射");
  }
}
