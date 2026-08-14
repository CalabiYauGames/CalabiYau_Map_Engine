/**
 * Geometry and persistence capabilities of items the model generator may use.
 *
 * `transformMode` is only the map record an actor can persist. It says nothing
 * about the actor's mesh, pivot, or suitability as model geometry, so every
 * generator item must also have an explicit, measured primitive prototype here.
 */

import type { PaintCandidate } from "../imageMap/paintFormula";
import { PLATE_ITEM_ID, PLATE_THICKNESS } from "../imageMap/plate";
import { GRID_EPSILON, type Vec3 } from "./cube";

export type NativeTransformMode = 1 | 2 | 3;
export type ModelPrimitiveKind = "cube" | "plate";
export type ModelScaleKind = "fixed" | "integer" | "continuous";
export type ModelRotationKind = "quarter-turn" | "none" | "continuous";

export interface ModelBlockCapability {
  readonly itemId: number;
  /** Measured local geometry; never inferred from the native transform mode. */
  readonly primitiveKind: ModelPrimitiveKind;
  readonly transformMode: NativeTransformMode;
  readonly scaleKind: ModelScaleKind;
  readonly rotationKind: ModelRotationKind;
  /** May cover an axis-aligned voxel box using this prototype's own pivot. */
  readonly boxCover: boolean;
  /** Offered as a colour-selectable, axis-aligned cover for baseline voxels. */
  readonly ordinarySelectable: boolean;
  /** May replace source mesh surfaces with an independently rotated plate. */
  readonly adaptiveSurface: boolean;
  /** Inclusive per-axis actor scale ceiling; null means floating-point scale. */
  readonly maxScale: number | null;
}

export type ModelPaintCandidate = PaintCandidate & {
  primitiveKind: ModelPrimitiveKind;
  transformMode: NativeTransformMode;
};

export type ModelVoxelScaleConstraint = "free" | "integer" | "unit" | "unavailable";

const FIXED_CUBE_IDS = [1, 2, 4, 29, 37, 45, 121] as const;

function immutableCapability(value: ModelBlockCapability): ModelBlockCapability {
  return Object.freeze(value);
}

const CAPABILITIES: ReadonlyMap<number, ModelBlockCapability> = new Map([
  ...FIXED_CUBE_IDS.map((itemId) => [itemId, immutableCapability({
    itemId,
    primitiveKind: "cube" as const,
    transformMode: 1 as const,
    scaleKind: "fixed" as const,
    rotationKind: "quarter-turn" as const,
    boxCover: true,
    ordinarySelectable: true,
    adaptiveSurface: false,
    maxScale: 1,
  })] as const),
  [63, immutableCapability({
    itemId: 63,
    primitiveKind: "cube",
    transformMode: 3,
    scaleKind: "integer",
    rotationKind: "none",
    boxCover: true,
    ordinarySelectable: true,
    adaptiveSurface: false,
    maxScale: 0xff,
  })],
  [PLATE_ITEM_ID, immutableCapability({
    itemId: PLATE_ITEM_ID,
    primitiveKind: "plate",
    transformMode: 2,
    scaleKind: "continuous",
    rotationKind: "continuous",
    boxCover: true,
    // Item 7 has two independent roles: it may cover baseline voxels with its
    // measured face pivot, and it may replace eligible surfaces after rotation.
    ordinarySelectable: true,
    adaptiveSurface: true,
    maxScale: null,
  })],
]);

/** IDs whose baked meshes and pivots are explicitly supported by this planner. */
export function modelBlockItemIds(role: "ordinary" | "surface" | "all" = "all"): number[] {
  return [...CAPABILITIES.values()]
    .filter((capability) => role === "all"
      || (role === "ordinary" ? capability.ordinarySelectable : capability.adaptiveSurface))
    .map((capability) => capability.itemId)
    .sort((a, b) => a - b);
}

export function modelBlockCapability(itemId: number): ModelBlockCapability | null {
  return CAPABILITIES.get(itemId) ?? null;
}

/**
 * Resolve a measured capability against optional cooked catalog evidence.
 *
 * Passing `undefined` means the optional catalog is unavailable, so the baked
 * measurement above remains authoritative. Passing `null` means a loaded
 * catalog does not contain the item. A number means that catalog's native mode.
 * Loaded catalog evidence must exist and agree; otherwise the item is disabled
 * instead of writing a transform its native actor will discard.
 */
export function verifiedModelBlockCapability(
  itemId: number,
  catalogMode?: number | null,
): ModelBlockCapability | null {
  const capability = modelBlockCapability(itemId);
  if (!capability) return null;
  if (catalogMode !== undefined && catalogMode !== capability.transformMode) return null;
  return capability;
}

export function makeModelPaintCandidate(
  candidate: PaintCandidate,
  catalogMode?: number | null,
): ModelPaintCandidate | null {
  const capability = verifiedModelBlockCapability(candidate.itemId, catalogMode);
  if (!capability) return null;
  return {
    ...candidate,
    primitiveKind: capability.primitiveKind,
    transformMode: capability.transformMode,
  };
}

/** Return the measured capability only when the request has not forged it. */
export function capabilityForCandidate(candidate: ModelPaintCandidate): ModelBlockCapability | null {
  const capability = modelBlockCapability(candidate.itemId);
  if (
    !capability
    || candidate.primitiveKind !== capability.primitiveKind
    || candidate.transformMode !== capability.transformMode
  ) return null;
  return capability;
}

function near(value: number, target: number): boolean {
  return Math.abs(value - target) <= GRID_EPSILON;
}

function normalizedIntegerScale(value: number, maximum: number): number | null {
  if (!Number.isFinite(value)) return null;
  const normalized = Math.round(value);
  return normalized >= 1 && normalized <= maximum && near(value, normalized) ? normalized : null;
}

export interface VoxelCandidateContext {
  cellSize: { x: number; y: number; z: number };
  origin: { x: number; y: number; z: number };
}

/** Why a candidate cannot represent one voxel, or null when it can. */
export function voxelCandidateIssue(
  candidate: ModelPaintCandidate,
  context: VoxelCandidateContext,
): string | null {
  const capability = capabilityForCandidate(candidate);
  if (!capability || !capability.boxCover) return `物品 ${candidate.itemId} 没有可用于模型生成的几何原型。`;
  const edges = [context.cellSize.x, context.cellSize.y, context.cellSize.z];
  if (edges.some((edge) => !Number.isFinite(edge) || edge <= 0)) return "体素尺寸必须大于 0。";

  if (capability.scaleKind === "fixed") {
    const latticeOrigin = [context.origin.x, context.origin.y, context.origin.z]
      .every((value) => near(value, Math.round(value)));
    if (!latticeOrigin || !edges.every((edge) => near(edge, 1))) {
      return `物品 ${candidate.itemId} 是固定整格方块，只能覆盖 1 格体素并放在整格起点。`;
    }
  } else if (capability.scaleKind === "integer") {
    const maximum = capability.maxScale ?? 0xff;
    if (!edges.every((edge) => normalizedIntegerScale(edge, maximum) !== null)) {
      return `物品 ${candidate.itemId} 只支持每轴 1 到 ${maximum} 的整数缩放。`;
    }
  }
  return null;
}

/**
 * The union of sizes at least one candidate can persist.
 *
 * Automatic colour selection chooses among compatible candidates at solve
 * time, so a more capable candidate expands the valid size set instead of a
 * less capable candidate unnecessarily restricting it.
 */
export function voxelScaleConstraint(candidates: readonly ModelPaintCandidate[]): ModelVoxelScaleConstraint {
  const capabilities = candidates
    .map(capabilityForCandidate)
    .filter((value): value is ModelBlockCapability => value !== null && value.boxCover && value.ordinarySelectable);
  if (capabilities.some((value) => value.scaleKind === "continuous")) return "free";
  if (capabilities.some((value) => value.scaleKind === "integer")) return "integer";
  if (capabilities.some((value) => value.scaleKind === "fixed")) return "unit";
  return "unavailable";
}

/** Largest scale one baseline voxel candidate can persist on any one axis. */
export function maximumOrdinaryVoxelScale(candidates: readonly ModelPaintCandidate[]): number | null {
  const capabilities = candidates
    .map(capabilityForCandidate)
    .filter((value): value is ModelBlockCapability => value !== null && value.boxCover && value.ordinarySelectable);
  if (capabilities.length === 0) return null;
  return Math.max(...capabilities.map((capability) => capability.maxScale ?? Number.POSITIVE_INFINITY));
}

/** Maximum voxel counts a merged box may span without exceeding actor scale. */
export function maxVoxelSpans(
  candidate: ModelPaintCandidate,
  cellSize: { x: number; y: number; z: number },
): Vec3 | null {
  const capability = capabilityForCandidate(candidate);
  if (!capability || capability.maxScale === null || capability.scaleKind !== "integer") return null;
  const maximum = capability.maxScale;
  const normalized = [cellSize.x, cellSize.y, cellSize.z]
    .map((edge) => normalizedIntegerScale(edge, maximum));
  if (normalized.some((edge) => edge === null)) return null;
  return normalized.map((edge) => Math.floor(maximum / (edge as number))) as Vec3;
}

export interface ModelBoxTransform {
  /** Actor pivot in map cells. */
  position: Vec3;
  /** Actor-local Unreal scale. */
  scale: Vec3;
}

/** Convert a world-space cover box through the prototype's measured pivot. */
export function modelBoxTransform(
  candidate: ModelPaintCandidate,
  min: Vec3,
  size: Vec3,
): ModelBoxTransform {
  const capability = capabilityForCandidate(candidate);
  if (!capability?.boxCover) throw new Error(`物品 ${candidate.itemId} 不能覆盖体素盒。`);
  if (capability.primitiveKind === "plate") {
    return {
      position: [min[0] + size[0], min[1] + size[1] / 2, min[2] + size[2] / 2],
      scale: [size[0] / PLATE_THICKNESS, size[1], size[2]],
    };
  }
  let coveredSize = size;
  if (capability.scaleKind === "fixed" && size.every((edge) => near(edge, 1))) {
    coveredSize = [1, 1, 1];
  } else if (capability.scaleKind === "integer") {
    const maximum = capability.maxScale ?? 0xff;
    const normalized = size.map((edge) => normalizedIntegerScale(edge, maximum));
    if (normalized.every((edge) => edge !== null)) coveredSize = normalized as Vec3;
  }
  return {
    position: [min[0] + coveredSize[0] / 2, min[1] + coveredSize[1] / 2, min[2]],
    scale: [...coveredSize],
  };
}
