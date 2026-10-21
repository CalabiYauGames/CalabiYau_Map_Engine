/**
 * Turn a model into the blocks that reproduce it.
 *
 * Pure and DOM-free, and deliberately free of any import that pulls the parser
 * pack in, so the whole solve can run in a worker: decoding the file is
 * `loadModel.ts`'s job, and writing the `.data` is the pack's.
 *
 * The shape of the answer is the interesting part. A voxel is not a block --
 * it is a *request* for one -- and the three native persistence modes answer
 * it differently:
 *
 * - A voxel exactly one metre on a side, sitting on the lattice, is an ordinary
 *   placed block. It gets the compact 38-byte record the game itself writes,
 *   and in game it is indistinguishable from one a player put there by hand.
 * - Mode 2 items can carry a complete floating-point transform.
 * - Mode 3 items can carry a floating-point location and integer byte scales,
 *   but never a rotation.
 *
 * The item decides the mode; the generator never forces a more capable record
 * onto an item whose native actor class will discard it on the next save.
 */

import type { ActorBatch } from "../../data/compileInWorker";
import type { MapGrid } from "../../data/mapGrid";
import {
  solveBest,
  unionReachableRange,
  type Rgb,
  type ToneMapping,
} from "../imageMap/paintFormula";
import type { BoundsCheck } from "../imageMap/planImage";
import { PLATE_ITEM_ID } from "../imageMap/plate";
import { CENTIMETRES_PER_CELL, CUBE_ITEM_ID, gridCellFor, type Vec3 } from "./cube";
import {
  capabilityForCandidate,
  maxVoxelSpans,
  modelBoxTransform,
  voxelCandidateIssue,
  type ModelPaintCandidate,
  type NativeTransformMode,
} from "./blockCapabilities";
import { fitAdaptiveSurfaces, type AdaptiveSurfacePlan } from "./adaptiveSurfaces";
import { mergeVoxelBoxes } from "./mergeBoxes";
import { quantizeChannel } from "./modelOptions";
import {
  averageSurfaceColor,
  fillInterior,
  resampleVoxels,
  voxelizeMesh,
  VOXEL_EMPTY,
  VOXEL_INTERIOR,
  VOXEL_SURFACE,
  type ModelGeometry,
  type SparseVoxels,
  type SurfaceMaterial,
  type VoxelField,
  type VoxelGridSize,
} from "./voxelize";

// 中文：模型转方块（纯函数，可在 Worker 中运行）——体素化、合并与原生模式编码。

/**
 * The most voxels one grid may hold.
 *
 * The ceiling is memory, not taste: the accumulators the rasterizer needs are
 * sixteen bytes a voxel. Eight million is about 128 MB for those accumulators,
 * plus the resolved field, and permits a 200-cube or wide full-height figure
 * without letting one request consume the browser's entire address space.
 */
// 中文：模型生成的限制与模式枚举。
export const MAX_GRID_VOXELS = 8_000_000;

/** The most actors one model may produce, matching the picture generator's cap. */
export const MAX_ACTORS = 262_144;

/** Above this the model is legal but slow to build, load and edit. */
export const ACTOR_WARNING_THRESHOLD = 65_536;

/** Voxels along the model's height. 128 is already the map's full height. */
export const MAX_RESOLUTION = 512;

export type UpAxis = "y" | "z";

/** How a model is turned into buildable actors. */
export type GenerationMode = "adaptive" | "voxel" | "full-size";
export interface ModelSize3 { x: number; y: number; z: number }

export type { ModelPaintCandidate, NativeTransformMode } from "./blockCapabilities";

export const UP_AXIS_LABELS: Record<UpAxis, string> = {
  y: "Y 轴向上（glTF / GLB / FBX 的惯例）",
  z: "Z 轴向上（.vox、多数 OBJ / STL）",
};

// 中文：模型朝向：上轴、俯仰/偏航四分之一圈与镜像。
export interface ModelOrientation {
  /** Which of the source file's axes points up. */
  upAxis: UpAxis;
  /** Quarter turns about the map's X axis, applied before yaw. */
  pitchTurns?: number;
  /** Quarter turns about the map's vertical axis, 0-3. */
  yawTurns: number;
  /** Mirror across the map's Y axis, for a model that came out handed wrong. */
  mirror: boolean;
}

/** A model as the planner takes it: triangles, or voxels that were already voxels. */
export type PlanSource =
  | { kind: "mesh"; geometry: ModelGeometry; materials: readonly SurfaceMaterial[] }
  | { kind: "voxels"; voxels: SparseVoxels };

// 中文：模型解算输入：源、朝向、目标尺寸、分辨率、调色板与与网格。
export interface ModelPlanRequest {
  source: PlanSource;
  orientation: ModelOrientation;
  /** Exact finished size on the map's X/Y/Z axes, after orientation. */
  targetSize?: ModelSize3;
  /** Legacy uniform-scale input: the source up axis's finished length. */
  height?: number;
  /** Voxels along the source model's up axis. */
  resolution: number;
  /** Anchor cell: the min corner of the figure's footprint, at its feet. */
  origin: { x: number; y: number; z: number };
  /** The blocks a voxel may be made of, in preference order. */
  palette: readonly ModelPaintCandidate[];
  mapping: ToneMapping;
  grid: MapGrid;
  /** Fill what the surface encloses, instead of leaving a shell. */
  solid: boolean;
  /** Mixed adaptive shaping, classic voxels, or an all-Item-7 scalable cover. */
  generationMode?: GenerationMode;
  /** Fit conservative local tangent plates on smooth curves as well as exact rectangles. */
  enhanceAdaptiveSurfaces?: boolean;
  /** The measured paint surface for Item 7. Missing data safely falls back only in adaptive mode. */
  plateCandidate?: ModelPaintCandidate;
  /** Merge runs of identically painted voxels into stretched blocks. */
  merge: boolean;
  /** Longest run one block may cover, in voxels; 0 for no limit. */
  maxSpan: number;
  /** Colour levels per channel before solving, 0 for the full 256. */
  levels: number;
  /** Samples at or below this alpha place no voxel; negative ignores alpha. */
  alphaThreshold: number;
}

// 中文：解算统计：体素/方块数量、各类记录数量、字节数与颜色误差。
export interface ModelPlanStats {
  /** Voxels the model occupies, surface and interior together. */
  voxels: number;
  surface: number;
  interior: number;
  /** Blocks the plan places. */
  blocks: number;
  /** Blocks written as compact grid records. */
  compact: number;
  /** Blocks written as mode-3 axis-aligned integer-scale records. */
  axisAligned: number;
  /** Blocks written as mode-2 complete floating-point transforms. */
  scaled: number;
  /** Actor bytes the three record sizes add up to. */
  bytes: number;
  /** Distinct block-and-dye combinations the model needed. */
  shades: number;
  /** Source voxels clamped into the palette range, including voxels replaced by adaptive plates. */
  clipped: number;
  /** Mean absolute per-channel error over source voxel samples, 0-255. */
  meanError: number;
  maxError: number;
  reachable: [number, number];
  /** How many blocks of each item, most-used first. */
  mix: { itemId: number; count: number }[];
  /** Triangles dropped for having no area. */
  degenerate: number;
}

/** Remove exactly the surface voxels claimed by transformed plates. */
function fieldWithoutVoxels(field: VoxelField, removedVoxels: Uint8Array): VoxelField | null {
  if (removedVoxels.length < field.kind.length) throw new Error("塑形替换结果缺少体素标记。");
  const kind = field.kind.slice();
  const colors = field.colors.slice();
  let surface = field.surface;
  let interior = field.interior;
  for (let index = 0; index < kind.length; index += 1) {
    if (!removedVoxels[index]) continue;
    if (kind[index] !== VOXEL_SURFACE) throw new Error("塑形候选试图替换非表面体素。");
    surface -= 1;
    kind[index] = VOXEL_EMPTY;
    colors.fill(0, index * 3, index * 3 + 3);
  }
  if (surface + interior === 0) return null;
  return { size: field.size, kind, colors, surface, interior, degenerate: field.degenerate };
}

function distinctShades(itemIds: Uint16Array, dyes: Uint8Array): number {
  const keys = new Set<number>();
  for (let block = 0; block < itemIds.length; block += 1) {
    keys.add(itemIds[block] * 0x1000000
      + ((dyes[block * 3] << 16) | (dyes[block * 3 + 1] << 8) | dyes[block * 3 + 2]));
  }
  return keys.size;
}

function composeHybridPlan(
  generationMode: "adaptive" | "full-size",
  field: VoxelField,
  span: { x: number; y: number; z: number },
  cellSize: ModelSize3,
  fitted: AdaptiveSurfacePlan,
  fallbackField: VoxelField | null,
  fallback: ClassicPrimitivePlan | null,
  fallbackPalette: readonly ModelPaintCandidate[],
  candidate: ModelPaintCandidate,
): ModelPlan {
  const fallbackCount = fallback?.count ?? 0;
  const blockCount = fitted.count + fallbackCount;
  const oriented = new Uint8Array(blockCount);
  oriented.fill(1, 0, fitted.count);
  if (fallback) oriented.set(fallback.oriented, fitted.count);
  const transformModes = new Uint8Array(blockCount);
  transformModes.fill(2, 0, fitted.count);
  if (fallback) transformModes.set(fallback.transformModes, fitted.count);
  const itemIds = fallback ? concatenate(fitted.itemIds, fallback.itemIds) : fitted.itemIds;
  const dyes = fallback ? concatenate(fitted.dyes, fallback.dyes) : fitted.dyes;
  const rendered = fallback ? concatenate(fitted.rendered, fallback.rendered) : fitted.rendered;
  const compactCount = fallback?.compactCount ?? 0;
  const axisAlignedCount = fallback?.axisAlignedCount ?? 0;
  const mix = new Map<number, number>();
  for (const itemId of itemIds) mix.set(itemId, (mix.get(itemId) ?? 0) + 1);
  const voxels = field.surface + field.interior;
  const fallbackVoxels = fallbackField ? fallbackField.surface + fallbackField.interior : 0;
  const errorSamples = fitted.colorSamples + fallbackVoxels;
  return {
    kind: "model",
    generationMode,
    cellSize,
    voxelSize: Math.min(cellSize.x, cellSize.y, cellSize.z),
    counts: field.size,
    mins: fallback ? concatenate(fitted.mins, fallback.mins) : fitted.mins,
    sizes: fallback ? concatenate(fitted.sizes, fallback.sizes) : fitted.sizes,
    positions: fallback ? concatenate(fitted.positions, fallback.positions) : fitted.positions,
    scales: fallback ? concatenate(fitted.scales, fallback.scales) : fitted.scales,
    rotations: fallback ? concatenate(fitted.rotations, fallback.rotations) : fitted.rotations,
    oriented,
    transformModes,
    itemIds,
    dyes,
    rendered,
    compact: fallback ? concatenate(fitted.compact, fallback.compact) : fitted.compact,
    blocks: blockCount,
    span,
    stats: {
      voxels,
      surface: field.surface,
      interior: field.interior,
      blocks: blockCount,
      compact: compactCount,
      axisAligned: axisAlignedCount,
      scaled: blockCount - compactCount - axisAlignedCount,
      bytes: compactCount * 38 + axisAlignedCount * 46 + (blockCount - compactCount - axisAlignedCount) * 67,
      shades: distinctShades(itemIds, dyes),
      clipped: fitted.clipped + (fallback?.clipped ?? 0),
      meanError: errorSamples === 0 ? 0 : (fitted.errorSum + (fallback?.errorSum ?? 0)) / (errorSamples * 3),
      maxError: Math.max(fitted.maxError, fallback?.maxError ?? 0),
      reachable: unionReachableRange([...fallbackPalette, candidate]),
      mix: [...mix].map(([itemId, count]) => ({ itemId, count })).sort((a, b) => b.count - a.count || a.itemId - b.itemId),
      degenerate: field.degenerate,
    },
  };
}

function adaptiveModelPlan(
  request: ModelPlanRequest,
  oriented: OrientedModel,
  field: VoxelField,
  span: { x: number; y: number; z: number },
  flipWinding: boolean,
  fallbackRequest: ModelPlanRequest,
  baseline: ClassicVoxelBaseline,
): ModelPlan | null {
  const candidate = request.plateCandidate;
  if (
    request.generationMode !== "adaptive"
    || request.source.kind !== "mesh"
    || !oriented.geometry
    || !candidate
    || candidate.itemId !== PLATE_ITEM_ID
    || candidate.transformMode !== 2
  ) return null;
  const fitted: AdaptiveSurfacePlan | null = fitAdaptiveSurfaces({
    geometry: oriented.geometry,
    materials: request.source.materials,
    field,
    cellSize: [oriented.cellSize.x, oriented.cellSize.y, oriented.cellSize.z],
    origin: [request.origin.x, request.origin.y, request.origin.z],
    span: [span.x, span.y, span.z],
    candidate,
    mapping: request.mapping,
    alphaThreshold: request.alphaThreshold,
    flipWinding,
    enhanced: request.enhanceAdaptiveSurfaces !== false,
    merge: request.merge,
    maxSpan: request.maxSpan,
    levels: request.levels,
    maxPieces: MAX_ACTORS,
    baseline: {
      labels: baseline.labels,
      rendered: baseline.labelRendered,
    },
  });
  if (!fitted) return null;
  const fallbackField = fieldWithoutVoxels(field, fitted.removedVoxels);
  const fallback = fallbackField
    ? classicPrimitivePlan(fallbackField, fallbackRequest, oriented.cellSize, MAX_ACTORS - fitted.count)
    : null;
  const blockCount = fitted.count + (fallback?.count ?? 0);
  if (blockCount > MAX_ACTORS) {
    throw new Error(`需要 ${blockCount.toLocaleString()} 个方块，超过上限 ${MAX_ACTORS.toLocaleString()}，请降低模型复杂度。`);
  }
  // Axis-aligned substitutions are only an optimization. A genuinely oblique
  // plate also improves the silhouette, so it may spend actors to remove voxel
  // stair steps while remaining under the hard map limit.
  if (fitted.shapedFeatures === 0 && blockCount > baseline.count) return null;
  return composeHybridPlan("adaptive", field, span, oriented.cellSize, fitted, fallbackField, fallback, fallbackRequest.palette, candidate);
}

// 中文：模型方案输出：每块的格子、变换、物品与染料，以及预览信息。
export interface ModelPlan {
  kind: "model";
  /** The algorithm that actually produced this plan (adaptive can fall back). */
  generationMode: GenerationMode;
  /** Per-axis physical size of one voxel in cells; absent only on legacy plans. */
  cellSize?: ModelSize3;
  /** Smallest voxel edge, retained for compatibility with older consumers. */
  voxelSize: number;
  /** The voxel grid's dimensions. */
  counts: VoxelGridSize;
  /** Min corner of each block in cells, three per block. */
  mins: Float32Array;
  /** Size of each block in cells, three per block. */
  sizes: Float32Array;
  /** Actor pivot in map cells, three values per block. */
  positions: Float32Array;
  /** Actor-local UE scale, three values per block. */
  scales: Float32Array;
  /** Per-actor UE pitch/yaw/roll in degrees. */
  rotations: Float32Array;
  /** 1 where this primitive requires its own rotation. */
  oriented: Uint8Array;
  /** Native persistence mode selected by the actor's cooked class. */
  transformModes: Uint8Array;
  itemIds: Uint16Array;
  /** The dye bytes written to the file, three per block. */
  dyes: Uint8Array;
  /** What the game will show, three per block -- the preview colour. */
  rendered: Uint8Array;
  /** 1 where the block is a plain grid cube, i.e. a compact record. */
  compact: Uint8Array;
  blocks: number;
  /** Cells the figure occupies, per axis. */
  span: { x: number; y: number; z: number };
  stats: ModelPlanStats;
}

/* -------------------------------------------------------------------------- *
 * Orientation
 * -------------------------------------------------------------------------- */

/**
 * A signed axis permutation: target axis `t` takes source axis `axis[t]`,
 * negated when `sign[t]` is -1.
 *
 * Every orientation control is one of these, and so is their composition, so
 * three separate controls cost one 3x3 integer matrix rather than three matrix
 * multiplies per vertex.
 */
export interface AxisPermutation {
  axis: [number, number, number];
  sign: [number, number, number];
}

/**
 * The map's axes as seen from the model's.
 *
 * A Y-up model is a Three.js scene, and the app already knows how a Three.js
 * point becomes an Unreal one: `ue = (-x, -z, y)`. Using that exact mapping is
 * what makes the finished blocks sit where the model looked like it was --
 * anything else and the figure comes out mirrored, which on a character is
 * obvious and on a logo is fatal.
 *
 * A Z-up model is the same thing pre-rolled a quarter turn about X, which
 * collapses to `ue = (-x, y, z)`. Both have determinant -1, which is the point:
 * Three.js is right-handed and Unreal is not, so an *odd* number of flips is
 * what preserves the model's handedness rather than reversing it.
 */
const BASE_PERMUTATION: Record<UpAxis, AxisPermutation> = {
  y: { axis: [0, 2, 1], sign: [-1, -1, 1] },
  z: { axis: [0, 1, 2], sign: [-1, 1, 1] },
};

const MIRROR: AxisPermutation = { axis: [0, 1, 2], sign: [1, -1, 1] };

/** Quarter turns about the vertical axis: (x, y) -> (-y, x). */
const YAW: AxisPermutation[] = [
  { axis: [0, 1, 2], sign: [1, 1, 1] },
  { axis: [1, 0, 2], sign: [-1, 1, 1] },
  { axis: [0, 1, 2], sign: [-1, -1, 1] },
  { axis: [1, 0, 2], sign: [1, -1, 1] },
];

/** Quarter turns about map X: (y, z) -> (-z, y). */
const PITCH: AxisPermutation[] = [
  { axis: [0, 1, 2], sign: [1, 1, 1] },
  { axis: [0, 2, 1], sign: [1, -1, 1] },
  { axis: [0, 1, 2], sign: [1, -1, -1] },
  { axis: [0, 2, 1], sign: [1, 1, -1] },
];

/** `second` applied after `first`. */
function composePermutations(first: AxisPermutation, second: AxisPermutation): AxisPermutation {
  const axis: [number, number, number] = [0, 0, 0];
  const sign: [number, number, number] = [1, 1, 1];
  for (let target = 0; target < 3; target += 1) {
    const middle = second.axis[target];
    axis[target] = first.axis[middle];
    sign[target] = second.sign[target] * first.sign[middle];
  }
  return { axis, sign };
}

// 中文：将朝向展开为轴置换（含符号），供后续坐标变换使用。
export function orientationPermutation(orientation: ModelOrientation): AxisPermutation {
  const pitchTurns = ((Math.round(orientation.pitchTurns ?? 0) % 4) + 4) % 4;
  const yawTurns = ((Math.round(orientation.yawTurns) % 4) + 4) % 4;
  let permutation = BASE_PERMUTATION[orientation.upAxis];
  if (orientation.mirror) permutation = composePermutations(permutation, MIRROR);
  permutation = composePermutations(permutation, PITCH[pitchTurns]);
  return composePermutations(permutation, YAW[yawTurns]);
}

/**
 * Whether this orientation turns the model inside out, handedness-wise.
 *
 * -1 is the *correct* case, not the exceptional one: Three.js is right-handed
 * and Unreal is not, so the change of basis between them must reflect an axis
 * for the model to keep its own chirality. What that costs is triangle winding,
 * which reverses with the coordinates -- so this is also the answer to "which
 * way does a face's normal point now".
 */
// 中文：置换行列式；为负说明发生了镜像，需要翻转三角形环绕。
export function permutationDeterminant(permutation: AxisPermutation): number {
  const [i, j, k] = permutation.axis;
  // The Levi-Civita symbol of the axis permutation, times the signs.
  const parity = (i - j) * (j - k) * (k - i) > 0 ? 1 : -1;
  return parity * permutation.sign[0] * permutation.sign[1] * permutation.sign[2];
}

/* -------------------------------------------------------------------------- *
 * Bounds
 * -------------------------------------------------------------------------- */

/**
 * Whether a figure of this size fits at this origin.
 *
 * Continuous rather than per cell, for the same reason the full-size picture
 * mode is: a quarter-metre voxel grid is 96 cells and a bit, and refusing it
 * because the bit is not a whole cell would be refusing the feature.
 */
// 中文：检查模型占位是否落在地图边界内。
export function checkModelBounds(
  span: { x: number; y: number; z: number },
  origin: { x: number; y: number; z: number },
  grid: MapGrid,
): BoundsCheck {
  const axes: [keyof MapGrid, string][] = [["x", "X"], ["y", "Y"], ["z", "Z"]];
  for (const [axis, label] of axes) {
    const start = origin[axis];
    if (!Number.isFinite(start) || start < 0) return { ok: false, message: `${label} 起点必须是不小于 0 的数值。`, span };
    if (start + span[axis] > grid[axis] + 1e-6) {
      return {
        ok: false,
        message: `超出地图边界：${label} 需要 ${start.toFixed(2)} – ${(start + span[axis]).toFixed(2)} 格，地图只有 0 – ${grid[axis]}。`,
        span,
      };
    }
  }
  return { ok: true, message: "", span };
}

/**
 * Largest whole-cell height that initially fits a model in the current map.
 *
 * The horizontal voxel counts include the same ceil used by `orientMesh`, so
 * a long, thin model does not open with an avoidable bounds error caused by the
 * final partial voxel. Returning at least one leaves genuinely impossible
 * aspect ratios to the normal bounds message rather than producing height 0.
 */
// 中文：在剩余高度与分辨率限制下计算可用的纵向体素数。
export function fittedModelHeight(
  size: readonly [number, number, number],
  upAxis: UpAxis,
  resolution: number,
  preferred: number,
  origin: { x: number; y: number; z: number },
  grid: MapGrid,
): number {
  const up = upAxis === "y" ? 1 : 2;
  const across: [number, number] = upAxis === "y" ? [0, 2] : [0, 1];
  const modelHeight = size[up];
  if (!(modelHeight > 0) || !(resolution > 0)) return Math.max(1, Math.floor(Math.min(preferred, grid.z - origin.z)));
  const unitsPerVoxel = modelHeight / resolution;
  const count = (axis: number): number => Math.max(1, Math.ceil(size[axis] / unitsPerVoxel - 1e-9));
  const cap = Math.min(
    preferred,
    grid.z - origin.z,
    (grid.x - origin.x) * resolution / count(across[0]),
    (grid.y - origin.y) * resolution / count(across[1]),
  );
  return Math.max(1, Math.floor(cap + 1e-9));
}

/* -------------------------------------------------------------------------- *
 * Planning
 * -------------------------------------------------------------------------- */

interface OrientedModel {
  /** Positions in voxel index space, nine per triangle; null for a voxel source. */
  geometry: ModelGeometry | null;
  /** A voxel source already permuted into the map's axes. */
  voxels: SparseVoxels | null;
  counts: VoxelGridSize;
  /** Per-axis physical size of one voxel in cells (metres). */
  cellSize: ModelSize3;
}

type OrientedShape = Omit<OrientedModel, "cellSize">;

function sourceUpIndex(upAxis: UpAxis): 1 | 2 {
  return upAxis === "y" ? 1 : 2;
}

function countsForPermutation(
  size: readonly [number, number, number],
  upAxis: UpAxis,
  resolution: number,
  permutation: AxisPermutation,
): VoxelGridSize {
  if (!Number.isInteger(resolution) || resolution < 1 || resolution > MAX_RESOLUTION) {
    throw new Error(`分辨率必须是 1 – ${MAX_RESOLUTION} 之间的整数。`);
  }
  for (const value of size) {
    if (!Number.isFinite(value) || value < 0) throw new Error("模型尺寸必须是有限的非负数值。");
  }
  const upSize = size[sourceUpIndex(upAxis)];
  if (!(upSize > 0)) throw new Error("模型上方向的尺寸为 0，无法按该方向定分辨率。");
  const sourceUnitsPerVoxel = upSize / resolution;
  const sourceCounts = size.map((value) => Math.max(1, Math.ceil(value / sourceUnitsPerVoxel - 1e-9)));
  return {
    x: sourceCounts[permutation.axis[0]],
    y: sourceCounts[permutation.axis[1]],
    z: sourceCounts[permutation.axis[2]],
  };
}

/** Voxel-grid dimensions after the complete model orientation is applied. */
export function orientedModelCounts(
  size: readonly [number, number, number],
  orientation: ModelOrientation,
  resolution: number,
): VoxelGridSize {
  return countsForPermutation(size, orientation.upAxis, resolution, orientationPermutation(orientation));
}

function physicalCellSize(request: ModelPlanRequest, counts: VoxelGridSize): ModelSize3 {
  if (request.targetSize) {
    for (const axis of ["x", "y", "z"] as const) {
      const value = request.targetSize[axis];
      if (!Number.isFinite(value) || !(value > 0)) throw new Error(`成品 ${axis.toUpperCase()} 尺寸必须是大于 0 的有限数值。`);
    }
    return {
      x: request.targetSize.x / counts.x,
      y: request.targetSize.y / counts.y,
      z: request.targetSize.z / counts.z,
    };
  }
  if (!Number.isFinite(request.height) || !((request.height ?? 0) > 0)) throw new Error("模型尺寸必须大于 0。");
  const edge = (request.height as number) / request.resolution;
  return { x: edge, y: edge, z: edge };
}

function uniformCellSize(size: ModelSize3): boolean {
  const largest = Math.max(size.x, size.y, size.z);
  const tolerance = Math.max(1, largest) * 1e-6;
  return Math.abs(size.x - size.y) <= tolerance && Math.abs(size.x - size.z) <= tolerance;
}

function ordinaryVoxelPalette(request: ModelPlanRequest, cellSize: ModelSize3): readonly ModelPaintCandidate[] {
  const context = { cellSize, origin: request.origin };
  return request.palette.filter((candidate) => {
    const capability = capabilityForCandidate(candidate);
    return capability?.ordinarySelectable === true && voxelCandidateIssue(candidate, context) === null;
  });
}

function ordinaryVoxelRequest(request: ModelPlanRequest, cellSize: ModelSize3): ModelPlanRequest {
  const palette = ordinaryVoxelPalette(request, cellSize);
  if (palette === request.palette) return request;
  return { ...request, palette };
}

/** Snap tolerated native scale noise once so every downstream box shares the same lattice. */
function normalizedOrdinaryCellSize(
  palette: readonly ModelPaintCandidate[],
  cellSize: ModelSize3,
): ModelSize3 {
  for (const candidate of palette) {
    const capability = capabilityForCandidate(candidate);
    if (capability?.scaleKind === "fixed") {
      return cellSize.x === 1 && cellSize.y === 1 && cellSize.z === 1
        ? cellSize
        : { x: 1, y: 1, z: 1 };
    }
    if (capability?.scaleKind === "integer") {
      const normalized = {
        x: Math.round(cellSize.x),
        y: Math.round(cellSize.y),
        z: Math.round(cellSize.z),
      };
      return normalized.x === cellSize.x && normalized.y === cellSize.y && normalized.z === cellSize.z
        ? cellSize
        : normalized;
    }
  }
  return cellSize;
}

function requireOrdinaryVoxelPalette(request: ModelPlanRequest): void {
  if (request.palette.length === 0) {
    throw new Error("没有适合当前体素尺寸的体素构件；请调整成品尺寸，或选择支持该缩放的已验证方块或斜坡。");
  }
}

/** Reindex a sparse voxel model into the map's axes. */
function orientVoxels(voxels: SparseVoxels, permutation: AxisPermutation): SparseVoxels {
  const source = [voxels.size.x, voxels.size.y, voxels.size.z];
  const size: VoxelGridSize = {
    x: source[permutation.axis[0]],
    y: source[permutation.axis[1]],
    z: source[permutation.axis[2]],
  };
  const cells = new Uint16Array(voxels.count * 3);
  for (let index = 0; index < voxels.count; index += 1) {
    for (let target = 0; target < 3; target += 1) {
      const from = permutation.axis[target];
      const value = voxels.cells[index * 3 + from];
      cells[index * 3 + target] = permutation.sign[target] > 0 ? value : source[from] - 1 - value;
    }
  }
  return { size, cells, colors: voxels.colors, count: voxels.count };
}

/** Apply the orientation to a triangle soup, then rescale it into voxel space. */
function orientMesh(
  geometry: ModelGeometry,
  orientation: ModelOrientation,
  permutation: AxisPermutation,
  resolution: number,
): OrientedShape {
  const vertexCount = geometry.triangleCount * 3;
  const positions = new Float32Array(vertexCount * 3);
  const sourceLow = [Infinity, Infinity, Infinity];
  const sourceHigh = [-Infinity, -Infinity, -Infinity];
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    for (let sourceAxis = 0; sourceAxis < 3; sourceAxis += 1) {
      const sourceValue = geometry.positions[vertex * 3 + sourceAxis];
      if (sourceValue < sourceLow[sourceAxis]) sourceLow[sourceAxis] = sourceValue;
      if (sourceValue > sourceHigh[sourceAxis]) sourceHigh[sourceAxis] = sourceValue;
    }
    for (let target = 0; target < 3; target += 1) {
      const value = geometry.positions[vertex * 3 + permutation.axis[target]] * permutation.sign[target];
      positions[vertex * 3 + target] = value;
      if (value < low[target]) low[target] = value;
      if (value > high[target]) high[target] = value;
    }
  }
  if (!Number.isFinite(low[0]) || !Number.isFinite(high[2])) throw new Error("模型没有可用的顶点。");

  const sourceSize: [number, number, number] = [
    sourceHigh[0] - sourceLow[0],
    sourceHigh[1] - sourceLow[1],
    sourceHigh[2] - sourceLow[2],
  ];
  const sourceUpSize = sourceSize[sourceUpIndex(orientation.upAxis)];
  if (!(sourceUpSize > 0)) throw new Error("模型上方向的尺寸为 0，无法按该方向定分辨率。");
  const unitsPerVoxel = sourceUpSize / resolution;
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    for (let target = 0; target < 3; target += 1) {
      positions[vertex * 3 + target] = (positions[vertex * 3 + target] - low[target]) / unitsPerVoxel;
    }
  }

  return {
    geometry: { ...geometry, positions },
    voxels: null,
    counts: countsForPermutation(sourceSize, orientation.upAxis, resolution, permutation),
  };
}

function orientModel(request: ModelPlanRequest, permutation: AxisPermutation): OrientedModel {
  const { resolution } = request;
  let shape: OrientedShape;
  if (request.source.kind === "mesh") {
    shape = orientMesh(request.source.geometry, request.orientation, permutation, resolution);
  } else {
    const source = request.source.voxels;
    const sourceSize: [number, number, number] = [source.size.x, source.size.y, source.size.z];
    shape = {
      geometry: null,
      voxels: orientVoxels(source, permutation),
      counts: countsForPermutation(sourceSize, request.orientation.upAxis, resolution, permutation),
    };
  }
  return { ...shape, cellSize: physicalCellSize(request, shape.counts) };
}

/**
 * Solve the colour of every occupied voxel, and label it.
 *
 * The label is the merge criterion, so it has to be exactly "the block this
 * voxel becomes": the item and the three dye bytes, and nothing about where
 * that came from. Two source colours a hair apart routinely solve to the same
 * dye -- which is the whole point of the colour-level control -- and labelling
 * by the source would leave them unmergeable for a difference that no longer
 * exists.
 *
 * Two maps rather than one: the source colour is cached because a model has
 * thousands of distinct colours and hundreds of thousands of voxels, and the
 * solve only depends on the colour; the result is interned because that is what
 * identity means here.
 */
interface LabelledVoxelPlan {
  labels: Int32Array;
  itemIds: number[];
  transformModes: NativeTransformMode[];
  dyes: Rgb[];
  rendered: Rgb[];
  clipped: number;
  errorSum: number;
  maxError: number;
}

// 中文：将体素逐个映射成方块，写入拉伸盒与颜色标签。
function labelVoxels(
  field: VoxelField,
  request: ModelPlanRequest,
): LabelledVoxelPlan {
  const count = field.size.x * field.size.y * field.size.z;
  const labels = new Int32Array(count).fill(-1);
  const reachable = unionReachableRange(request.palette);
  const bySource = new Map<number, number>();
  const byResult = new Map<number, number>();
  const candidateByItem = new Map<number, ModelPaintCandidate>();
  for (const candidate of request.palette) {
    if (!candidateByItem.has(candidate.itemId)) candidateByItem.set(candidate.itemId, candidate);
  }
  const itemIds: number[] = [];
  const transformModes: NativeTransformMode[] = [];
  const dyes: Rgb[] = [];
  const rendered: Rgb[] = [];
  const clippedByLabel: boolean[] = [];
  let clipped = 0;
  let errorSum = 0;
  let maxError = 0;

  for (let index = 0; index < count; index += 1) {
    if (field.kind[index] === VOXEL_EMPTY) continue;
    const red = field.colors[index * 3];
    const green = field.colors[index * 3 + 1];
    const blue = field.colors[index * 3 + 2];
    const sourceKey = (red << 16) | (green << 8) | blue;
    let label = bySource.get(sourceKey);
    if (label === undefined) {
      const target: Rgb = [
        quantizeChannel(red, request.levels),
        quantizeChannel(green, request.levels),
        quantizeChannel(blue, request.levels),
      ];
      const solved = solveBest(request.palette, target, request.mapping, reachable);
      const transformMode = candidateByItem.get(solved.itemId)?.transformMode;
      if (transformMode === undefined) throw new Error(`物品 ${solved.itemId} 缺少原生 Transform 模式。`);
      // ItemIDs reach 0xffff, so the key is arithmetic rather than bit shifts:
      // `itemId << 24` would overflow into the sign bit.
      const resultKey = (solved.itemId * 4 + transformMode) * 0x1000000
        + ((solved.input[0] << 16) | (solved.input[1] << 8) | solved.input[2]);
      const existing = byResult.get(resultKey);
      if (existing === undefined) {
        label = itemIds.length;
        itemIds.push(solved.itemId);
        transformModes.push(transformMode);
        dyes.push([...solved.input] as Rgb);
        rendered.push([...solved.rendered] as Rgb);
        clippedByLabel.push(solved.clipped);
        byResult.set(resultKey, label);
      } else {
        label = existing;
      }
      bySource.set(sourceKey, label);
    }
    labels[index] = label;
    if (clippedByLabel[label]) clipped += 1;
    const shown = rendered[label];
    for (let channel = 0; channel < 3; channel += 1) {
      const error = Math.abs(shown[channel] - field.colors[index * 3 + channel]);
      errorSum += error;
      if (error > maxError) maxError = error;
    }
  }

  return { labels, itemIds, transformModes, dyes, rendered, clipped, errorSum, maxError };
}

interface ClassicVoxelBaseline {
  field: VoxelField;
  labelled: LabelledVoxelPlan;
  /** Per-voxel final colour/item labels used by adaptive comparison. */
  labels: Int32Array;
  /** Rendered colour for each label. */
  labelRendered: Rgb[];
  /** Grid-space cover used by the classic output and adaptive fallback. */
  voxelMins: Int32Array;
  voxelSizes: Int32Array;
  voxelLabels: Int32Array;
  count: number;
}

interface ClassicPrimitivePlan extends ClassicVoxelBaseline {
  mins: Float32Array;
  sizes: Float32Array;
  positions: Float32Array;
  scales: Float32Array;
  rotations: Float32Array;
  oriented: Uint8Array;
  transformModes: Uint8Array;
  itemIds: Uint16Array;
  dyes: Uint8Array;
  rendered: Uint8Array;
  compact: Uint8Array;
  compactCount: number;
  axisAlignedCount: number;
  shades: number;
  clipped: number;
  errorSum: number;
  maxError: number;
}

function classicVoxelBaseline(
  field: VoxelField,
  request: ModelPlanRequest,
  cellSize: ModelSize3,
  maxBlocks = Number.POSITIVE_INFINITY,
): ClassicVoxelBaseline {
  const labelled = labelVoxels(field, request);
  const candidatesByItem = new Map(request.palette.map((candidate) => [candidate.itemId, candidate]));
  const mergeableLabels = new Uint8Array(labelled.itemIds.length);
  const forceMergeLabels = new Uint8Array(labelled.itemIds.length);
  const maxSpansByLabel = new Uint32Array(labelled.itemIds.length * 3);
  for (let label = 0; label < labelled.itemIds.length; label += 1) {
    const candidate = candidatesByItem.get(labelled.itemIds[label]);
    const capability = candidate ? capabilityForCandidate(candidate) : null;
    if (!candidate || !capability?.boxCover) {
      throw new Error(`物品 ${labelled.itemIds[label]} 没有可用于模型生成的几何原型。`);
    }
    mergeableLabels[label] = capability.scaleKind === "fixed" ? 0 : 1;
    // A plate only becomes a voxel cover by stretching its measured thin mesh.
    // Keep that optimization even when ordinary cubes are requested unmerged.
    forceMergeLabels[label] = capability.primitiveKind === "plate" ? 1 : 0;
    const spans = maxVoxelSpans(candidate, cellSize);
    if (spans) maxSpansByLabel.set(spans, label * 3);
  }
  const boxes = mergeVoxelBoxes(field.size, labelled.labels, {
    merge: request.merge,
    maxSpan: request.maxSpan,
    mergeableLabels,
    forceMergeLabels,
    maxSpansByLabel,
    maxBoxes: maxBlocks,
  });
  return {
    field,
    labelled,
    labels: labelled.labels,
    labelRendered: labelled.rendered,
    voxelMins: boxes.mins,
    voxelSizes: boxes.sizes,
    voxelLabels: boxes.labels,
    count: boxes.count,
  };
}

function materializeClassicPrimitivePlan(
  baseline: ClassicVoxelBaseline,
  request: ModelPlanRequest,
  cellSize: ModelSize3,
): ClassicPrimitivePlan {
  const { labelled } = baseline;
  const candidatesByItem = new Map(request.palette.map((candidate) => [candidate.itemId, candidate]));
  const mins = new Float32Array(baseline.count * 3);
  const sizes = new Float32Array(baseline.count * 3);
  const positions = new Float32Array(baseline.count * 3);
  const scales = new Float32Array(baseline.count * 3);
  const rotations = new Float32Array(baseline.count * 3);
  const oriented = new Uint8Array(baseline.count);
  const transformModes = new Uint8Array(baseline.count);
  const itemIds = new Uint16Array(baseline.count);
  const dyes = new Uint8Array(baseline.count * 3);
  const rendered = new Uint8Array(baseline.count * 3);
  const compact = new Uint8Array(baseline.count);
  const origin = [request.origin.x, request.origin.y, request.origin.z];
  const voxelEdges = [cellSize.x, cellSize.y, cellSize.z];
  let compactCount = 0;
  let axisAlignedCount = 0;
  for (let box = 0; box < baseline.count; box += 1) {
    const label = baseline.voxelLabels[box];
    const min: Vec3 = [0, 0, 0];
    const size: Vec3 = [0, 0, 0];
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = origin[axis] + baseline.voxelMins[box * 3 + axis] * voxelEdges[axis];
      size[axis] = baseline.voxelSizes[box * 3 + axis] * voxelEdges[axis];
      mins[box * 3 + axis] = min[axis];
      sizes[box * 3 + axis] = size[axis];
      dyes[box * 3 + axis] = labelled.dyes[label][axis];
      rendered[box * 3 + axis] = Math.round(labelled.rendered[label][axis]);
    }
    itemIds[box] = labelled.itemIds[label];
    const transformMode = labelled.transformModes[label];
    transformModes[box] = transformMode;
    const candidate = candidatesByItem.get(itemIds[box]);
    if (!candidate) throw new Error(`物品 ${itemIds[box]} 缺少模型构件能力。`);
    const transform = modelBoxTransform(candidate, min, size);
    const actorScale = transform.scale;
    for (let axis = 0; axis < 3; axis += 1) {
      positions[box * 3 + axis] = transform.position[axis];
      scales[box * 3 + axis] = actorScale[axis];
    }
    if (transformMode === 1) {
      if (!gridCellFor(min, size)) {
        throw new Error(`物品 ${itemIds[box]} 使用紧凑模式，只能生成 1 米整格方块；请把模型高度与分辨率设为相同值，或改用支持缩放的物品。`);
      }
      compact[box] = 1;
      compactCount += 1;
    } else if (transformMode === 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        const value = actorScale[axis];
        if (!Number.isInteger(value) || value < 0 || value > 0xff) {
          throw new Error(`物品 ${itemIds[box]} 使用轴对齐模式，缩放每轴必须是 0 到 255 的整数；当前尺寸为 ${actorScale.join(" × ")}。`);
        }
      }
      axisAlignedCount += 1;
    }
  }
  return {
    ...baseline,
    mins, sizes, positions, scales, rotations, oriented, transformModes, itemIds, dyes, rendered, compact,
    compactCount, axisAlignedCount, shades: labelled.itemIds.length, clipped: labelled.clipped,
    errorSum: labelled.errorSum, maxError: labelled.maxError,
  };
}

function classicPrimitivePlan(
  field: VoxelField,
  request: ModelPlanRequest,
  cellSize: ModelSize3,
  maxBlocks: number,
): ClassicPrimitivePlan {
  return materializeClassicPrimitivePlan(
    classicVoxelBaseline(field, request, cellSize, maxBlocks),
    request,
    cellSize,
  );
}

/**
 * Cover the resolved voxel field only with Item 7.
 *
 * Item 7 is not cube-pivoted: at unit scale it spans local X `[-0.25, 0]`
 * and is centred on Y/Z.  Put its pivot on each cover box's +X face, then
 * scale the thin axis by the measured quarter-metre thickness.  The resulting
 * world bounds exactly match the voxel cover while retaining a native mode-2
 * transform at any physical voxel size.
 */
function fullSizeModelPlan(
  field: VoxelField,
  request: ModelPlanRequest,
  oriented: OrientedModel,
  span: { x: number; y: number; z: number },
  candidate: ModelPaintCandidate,
  flipWinding: boolean,
): ModelPlan {
  // Full-size always uses Item 7's stretching ability. `maxSpan` remains an
  // explicit compatibility limit, but a stale merge=false UI preference must
  // never turn this mode into one actor per voxel.
  const fallbackRequest: ModelPlanRequest = { ...request, palette: [candidate], merge: true };
  const canShape = oriented.geometry !== null && request.source.kind === "mesh";
  const baseline = classicVoxelBaseline(
    field,
    fallbackRequest,
    oriented.cellSize,
    canShape ? Number.POSITIVE_INFINITY : MAX_ACTORS,
  );

  if (canShape && oriented.geometry && request.source.kind === "mesh") {
    const fitted = fitAdaptiveSurfaces({
      geometry: oriented.geometry,
      materials: request.source.materials,
      field,
      cellSize: [oriented.cellSize.x, oriented.cellSize.y, oriented.cellSize.z],
      origin: [request.origin.x, request.origin.y, request.origin.z],
      span: [span.x, span.y, span.z],
      candidate,
      mapping: request.mapping,
      alphaThreshold: request.alphaThreshold,
      flipWinding,
      // Non-uniform finished sizes can turn source rectangles into
      // parallelograms. Full-size only accepts exact physical rectangles;
      // approximate smooth fitting must never manufacture a shear.
      enhanced: false,
      merge: true,
      maxSpan: request.maxSpan,
      levels: request.levels,
      maxPieces: MAX_ACTORS,
      baseline: {
        labels: baseline.labels,
        rendered: baseline.labelRendered,
      },
    });
    if (fitted) {
      const residual = fieldWithoutVoxels(field, fitted.removedVoxels);
      const fallback = residual
        ? classicPrimitivePlan(residual, fallbackRequest, oriented.cellSize, MAX_ACTORS - fitted.count)
        : null;
      const blockCount = fitted.count + (fallback?.count ?? 0);
      if ((fitted.shapedFeatures > 0 || blockCount <= baseline.count) && blockCount <= MAX_ACTORS) {
        return composeHybridPlan(
          "full-size",
          field,
          span,
          oriented.cellSize,
          fitted,
          residual,
          fallback,
          [candidate],
          candidate,
        );
      }
    }
  }
  if (baseline.count > MAX_ACTORS) {
    throw new Error(`需要 ${baseline.count.toLocaleString()} 个斜坡，超过上限 ${MAX_ACTORS.toLocaleString()}，请降低分辨率或增大最大拉伸跨度。`);
  }
  const primitives = materializeClassicPrimitivePlan(baseline, fallbackRequest, oriented.cellSize);
  const voxels = field.surface + field.interior;
  return {
    kind: "model",
    generationMode: "full-size",
    cellSize: oriented.cellSize,
    voxelSize: Math.min(oriented.cellSize.x, oriented.cellSize.y, oriented.cellSize.z),
    counts: field.size,
    mins: primitives.mins,
    sizes: primitives.sizes,
    positions: primitives.positions,
    scales: primitives.scales,
    rotations: primitives.rotations,
    oriented: primitives.oriented,
    transformModes: primitives.transformModes,
    itemIds: primitives.itemIds,
    dyes: primitives.dyes,
    rendered: primitives.rendered,
    compact: primitives.compact,
    blocks: primitives.count,
    span,
    stats: {
      voxels,
      surface: field.surface,
      interior: field.interior,
      blocks: primitives.count,
      compact: 0,
      axisAligned: 0,
      scaled: primitives.count,
      bytes: primitives.count * 67,
      shades: primitives.shades,
      clipped: primitives.clipped,
      meanError: voxels === 0 ? 0 : primitives.errorSum / (voxels * 3),
      maxError: primitives.maxError,
      reachable: unionReachableRange([candidate]),
      mix: primitives.count === 0 ? [] : [{ itemId: PLATE_ITEM_ID, count: primitives.count }],
      degenerate: field.degenerate,
    },
  };
}

function concatenate<T extends Float32Array | Uint16Array | Uint8Array>(first: T, second: T): T {
  const result = new (first.constructor as { new(length: number): T })(first.length + second.length);
  result.set(first, 0);
  result.set(second, first.length);
  return result;
}

/**
 * Solve a model into blocks.
 *
 * Throws rather than truncates whenever the answer would not fit -- the grid,
 * the actor cap, the map's own bounds. Every one of those is a number still on
 * screen when it happens, and a silently smaller figure is far worse than a
 * refusal that says which number to lower.
 */
// 中文：模型解算主入口：体素化 → 合并 → 选择记录模式 → 输出方案。
export function planModel(request: ModelPlanRequest): ModelPlan {
  if (!Number.isInteger(request.resolution) || request.resolution < 1 || request.resolution > MAX_RESOLUTION) {
    throw new Error(`分辨率必须是 1 – ${MAX_RESOLUTION} 之间的整数。`);
  }
  if (!request.targetSize && !(Number.isFinite(request.height) && (request.height as number) > 0)) {
    throw new Error("模型尺寸必须大于 0。");
  }
  if (request.generationMode !== "full-size" && request.palette.length === 0) {
    throw new Error("至少要选择一种方块。");
  }
  const seenItemIds = new Set<number>();
  for (const candidate of request.palette) {
    if (!capabilityForCandidate(candidate)) throw new Error(`物品 ${candidate.itemId} 的模型构件类型或原生 Transform 模式无效。`);
    if (seenItemIds.has(candidate.itemId)) throw new Error(`物品 ${candidate.itemId} 在模型候选中重复。`);
    seenItemIds.add(candidate.itemId);
  }
  if (request.plateCandidate && request.plateCandidate.itemId !== PLATE_ITEM_ID) {
    throw new Error(`全尺寸模式固定使用 Item ${PLATE_ITEM_ID}。`);
  }
  if (request.plateCandidate && !capabilityForCandidate(request.plateCandidate)?.adaptiveSurface) {
    throw new Error(`斜坡物品 ${PLATE_ITEM_ID} 缺少已验证的可塑形平面能力。`);
  }
  if (request.generationMode === "full-size" && !request.plateCandidate) {
    throw new Error(`全尺寸模式需要原生 mode 2 的斜坡物品 ${PLATE_ITEM_ID}。`);
  }

  const permutation = orientationPermutation(request.orientation);
  const rawOriented = orientModel(request, permutation);
  if (request.generationMode !== "full-size" && !uniformCellSize(rawOriented.cellSize)) {
    throw new Error("自适应塑形与经典体素只支持锁定比例的成品尺寸；三轴独立尺寸请使用全尺寸模式。");
  }
  const compatibleOrdinary = request.generationMode === "full-size"
    ? request
    : ordinaryVoxelRequest(request, rawOriented.cellSize);
  const cellSize = request.generationMode === "full-size"
    ? rawOriented.cellSize
    : normalizedOrdinaryCellSize(compatibleOrdinary.palette, rawOriented.cellSize);
  const oriented = cellSize === rawOriented.cellSize ? rawOriented : { ...rawOriented, cellSize };
  const { counts } = oriented;
  const gridVoxels = counts.x * counts.y * counts.z;
  if (gridVoxels > MAX_GRID_VOXELS) {
    throw new Error(`体素网格 ${counts.x} × ${counts.y} × ${counts.z} 共 ${gridVoxels.toLocaleString()} 格，超过上限 ${MAX_GRID_VOXELS.toLocaleString()}，请降低分辨率。`);
  }

  const span = request.targetSize && cellSize === rawOriented.cellSize
    ? { ...request.targetSize }
    : { x: counts.x * cellSize.x, y: counts.y * cellSize.y, z: counts.z * cellSize.z };
  const bounds = checkModelBounds(span, request.origin, request.grid);
  if (!bounds.ok) throw new Error(bounds.message);

  const flipWinding = permutationDeterminant(permutation) < 0;
  let field = oriented.geometry
    ? voxelizeMesh(
      oriented.geometry,
      request.source.kind === "mesh" ? request.source.materials : [],
      counts,
      { alphaThreshold: request.alphaThreshold, flipWinding },
    )
    : resampleVoxels(oriented.voxels as SparseVoxels, counts);
  if (request.solid) field = fillInterior(field, averageSurfaceColor(field));

  if (request.generationMode === "full-size") {
    return fullSizeModelPlan(field, request, oriented, span, request.plateCandidate as ModelPaintCandidate, flipWinding);
  }

  const classicRequest = ordinaryVoxelRequest(request, cellSize);
  requireOrdinaryVoxelPalette(classicRequest);
  const canShape = request.generationMode === "adaptive"
    && request.source.kind === "mesh"
    && oriented.geometry !== null
    && request.plateCandidate?.itemId === PLATE_ITEM_ID
    && request.plateCandidate.transformMode === 2;
  const baseline = classicVoxelBaseline(
    field,
    classicRequest,
    cellSize,
    canShape ? Number.POSITIVE_INFINITY : MAX_ACTORS,
  );
  const adaptive = adaptiveModelPlan(request, oriented, field, span, flipWinding, classicRequest, baseline);
  if (adaptive) return adaptive;
  if (baseline.count > MAX_ACTORS) {
    throw new Error(`需要 ${baseline.count.toLocaleString()} 个方块，超过上限 ${MAX_ACTORS.toLocaleString()}，请降低分辨率或开启合并。`);
  }
  const classic = materializeClassicPrimitivePlan(baseline, classicRequest, cellSize);

  const mix = new Map<number, number>();
  for (const itemId of classic.itemIds) mix.set(itemId, (mix.get(itemId) ?? 0) + 1);

  const voxels = field.surface + field.interior;
  return {
    kind: "model",
    generationMode: "voxel",
    cellSize,
    voxelSize: Math.min(cellSize.x, cellSize.y, cellSize.z),
    counts,
    mins: classic.mins,
    sizes: classic.sizes,
    positions: classic.positions,
    scales: classic.scales,
    rotations: classic.rotations,
    oriented: classic.oriented,
    transformModes: classic.transformModes,
    itemIds: classic.itemIds,
    dyes: classic.dyes,
    rendered: classic.rendered,
    compact: classic.compact,
    blocks: classic.count,
    span,
    stats: {
      voxels,
      surface: field.surface,
      interior: field.interior,
      blocks: classic.count,
      compact: classic.compactCount,
      axisAligned: classic.axisAlignedCount,
      scaled: classic.count - classic.compactCount - classic.axisAlignedCount,
      bytes: classic.compactCount * 38
        + classic.axisAlignedCount * 46
        + (classic.count - classic.compactCount - classic.axisAlignedCount) * 67,
      shades: classic.shades,
      clipped: classic.clipped,
      meanError: voxels === 0 ? 0 : classic.errorSum / (voxels * 3),
      maxError: classic.maxError,
      reachable: unionReachableRange(classicRequest.palette),
      mix: [...mix].map(([itemId, count]) => ({ itemId, count })).sort((a, b) => b.count - a.count || a.itemId - b.itemId),
      degenerate: field.degenerate,
    },
  };
}

/**
 * Split a plan into the batches the writer takes.
 *
 * Each native transform mode has a distinct encoding. Mode 2 is split again
 * when primitives carry independent rotations, because the ordinary box batch
 * has one shared rotation while adaptive surfaces need one per actor.
 */
// 中文：按原生模式分批输出，供文件写入器直接消费。
export function planBatches(plan: ModelPlan): ActorBatch[] {
  let compactCount = 0;
  let scaledCount = 0;
  let orientedCount = 0;
  let axisAlignedCount = 0;
  for (let box = 0; box < plan.blocks; box += 1) {
    const mode = plan.transformModes[box];
    if (mode === 1) compactCount += 1;
    else if (mode === 3) axisAlignedCount += 1;
    else if (mode === 2 && plan.oriented[box]) orientedCount += 1;
    else if (mode === 2) scaledCount += 1;
    else throw new Error(`方块 ${box} 缺少有效的原生 Transform 模式。`);
  }
  const cells = new Uint16Array(compactCount * 3);
  const compactColors = new Uint8Array(compactCount * 3);
  const compactItems = new Uint16Array(compactCount);
  const positions = new Float32Array(scaledCount * 3);
  const scales = new Float32Array(scaledCount * 3);
  const scaledColors = new Uint8Array(scaledCount * 3);
  const scaledItems = new Uint16Array(scaledCount);
  const orientedPositions = new Float32Array(orientedCount * 3);
  const orientedScales = new Float32Array(orientedCount * 3);
  const orientedRotations = new Float32Array(orientedCount * 3);
  const orientedColors = new Uint8Array(orientedCount * 3);
  const orientedItems = new Uint16Array(orientedCount);
  const axisAlignedPositions = new Float32Array(axisAlignedCount * 3);
  const axisAlignedScales = new Uint8Array(axisAlignedCount * 3);
  const axisAlignedColors = new Uint8Array(axisAlignedCount * 3);
  const axisAlignedItems = new Uint16Array(axisAlignedCount);
  let compactAt = 0;
  let scaledAt = 0;
  let orientedAt = 0;
  let axisAlignedAt = 0;

  for (let box = 0; box < plan.blocks; box += 1) {
    const min: Vec3 = [plan.mins[box * 3], plan.mins[box * 3 + 1], plan.mins[box * 3 + 2]];
    const size: Vec3 = [plan.sizes[box * 3], plan.sizes[box * 3 + 1], plan.sizes[box * 3 + 2]];
    const mode = plan.transformModes[box];
    if (mode === 2 && plan.oriented[box]) {
      for (let axis = 0; axis < 3; axis += 1) {
        orientedPositions[orientedAt * 3 + axis] = plan.positions[box * 3 + axis] * CENTIMETRES_PER_CELL;
        orientedScales[orientedAt * 3 + axis] = plan.scales[box * 3 + axis];
        orientedRotations[orientedAt * 3 + axis] = plan.rotations[box * 3 + axis];
        orientedColors[orientedAt * 3 + axis] = plan.dyes[box * 3 + axis];
      }
      orientedItems[orientedAt] = plan.itemIds[box];
      orientedAt += 1;
      continue;
    }
    if (mode === 1) {
      const cell = gridCellFor(min, size);
      if (!cell) throw new Error(`物品 ${plan.itemIds[box]} 的 mode 1 方块不是单位整格。`);
      for (let axis = 0; axis < 3; axis += 1) {
        cells[compactAt * 3 + axis] = cell[axis];
        compactColors[compactAt * 3 + axis] = plan.dyes[box * 3 + axis];
      }
      compactItems[compactAt] = plan.itemIds[box];
      compactAt += 1;
      continue;
    }
    if (mode === 3) {
      for (let axis = 0; axis < 3; axis += 1) {
        const scale = plan.scales[box * 3 + axis];
        if (!Number.isInteger(scale) || scale < 0 || scale > 0xff) {
          throw new Error(`物品 ${plan.itemIds[box]} 的 mode 3 缩放轴 ${axis} 不是 0 到 255 的整数。`);
        }
        axisAlignedPositions[axisAlignedAt * 3 + axis] = plan.positions[box * 3 + axis] * CENTIMETRES_PER_CELL;
        axisAlignedScales[axisAlignedAt * 3 + axis] = scale;
        axisAlignedColors[axisAlignedAt * 3 + axis] = plan.dyes[box * 3 + axis];
      }
      axisAlignedItems[axisAlignedAt] = plan.itemIds[box];
      axisAlignedAt += 1;
      continue;
    }
    if (mode !== 2) throw new Error(`方块 ${box} 缺少有效的原生 Transform 模式。`);
    for (let axis = 0; axis < 3; axis += 1) {
      positions[scaledAt * 3 + axis] = plan.positions[box * 3 + axis] * CENTIMETRES_PER_CELL;
      scales[scaledAt * 3 + axis] = plan.scales[box * 3 + axis];
      scaledColors[scaledAt * 3 + axis] = plan.dyes[box * 3 + axis];
    }
    scaledItems[scaledAt] = plan.itemIds[box];
    scaledAt += 1;
  }

  const batches: ActorBatch[] = [];
  if (compactAt > 0) {
    batches.push({ kind: "blocks", cells, colors: compactColors, itemIds: compactItems, rotation: 0 });
  }
  if (scaledAt > 0) {
    batches.push({ kind: "boxes", positions, scales, colors: scaledColors, itemIds: scaledItems, rotation: [0, 0, 0] });
  }
  if (orientedAt > 0) {
    batches.push({
      kind: "oriented-boxes",
      positions: orientedPositions,
      scales: orientedScales,
      rotations: orientedRotations,
      colors: orientedColors,
      itemIds: orientedItems,
    });
  }
  if (axisAlignedAt > 0) {
    batches.push({
      kind: "axis-aligned",
      positions: axisAlignedPositions,
      scales: axisAlignedScales,
      colors: axisAlignedColors,
      itemIds: axisAlignedItems,
    });
  }
  return batches;
}

/**
 * The largest figure, in cells, that still fits at this origin.
 *
 * Height only: the footprint follows from the model's own proportions, so it is
 * not something a user can dial independently, and reporting a limit they
 * cannot act on would be noise.
 */
// 中文：在当前锚点下，模型最多还能长多高（格）。
export function maxModelHeight(origin: { z: number }, grid: MapGrid): number {
  return Math.max(0, grid.z - origin.z);
}

export { CENTIMETRES_PER_CELL, CUBE_ITEM_ID, VOXEL_SURFACE };
export type { SparseVoxels, SurfaceMaterial, ModelGeometry, VoxelGridSize };
