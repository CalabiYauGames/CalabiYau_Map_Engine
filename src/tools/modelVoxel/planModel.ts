/**
 * Turn a model into the blocks that reproduce it.
 *
 * Pure and DOM-free, and deliberately free of any import that pulls the parser
 * pack in, so the whole solve can run in a worker: decoding the file is
 * `loadModel.ts`'s job, and writing the `.data` is the pack's.
 *
 * The shape of the answer is the interesting part. A voxel is not a block --
 * it is a *request* for one -- and the two families of block the game offers
 * answer it differently:
 *
 * - A voxel exactly one metre on a side, sitting on the lattice, is an ordinary
 *   placed block. It gets the compact 38-byte record the game itself writes,
 *   and in game it is indistinguishable from one a player put there by hand.
 * - Anything else -- a finer voxel, or a run of identical voxels merged into
 *   one stretched block -- has to carry its own float scale, so it becomes a
 *   67-byte record.
 *
 * Which is why the plan carries both and marks each box with the one it needs.
 * At one metre with merging off, every record is compact and the file is the
 * same file a very patient player would have made. Turn merging on, or ask for
 * quarter-metre voxels, and the scaled records earn their keep: they are what
 * makes a figure with a face fit in a map at all.
 */

import type { ActorBatch } from "../../data/compileInWorker";
import type { MapGrid } from "../../data/mapGrid";
import {
  solveBest,
  unionReachableRange,
  type PaintCandidate,
  type Rgb,
  type ToneMapping,
} from "../imageMap/paintFormula";
import type { BoundsCheck } from "../imageMap/planImage";
import { boxLocation, boxScale, CENTIMETRES_PER_CELL, CUBE_ITEM_ID, gridCellFor, type Vec3 } from "./cube";
import { mergeVoxelBoxes } from "./mergeBoxes";
import {
  averageSurfaceColor,
  fillInterior,
  resampleVoxels,
  voxelizeMesh,
  VOXEL_EMPTY,
  VOXEL_SURFACE,
  type ModelGeometry,
  type SparseVoxels,
  type SurfaceMaterial,
  type VoxelField,
  type VoxelGridSize,
} from "./voxelize";

/**
 * The most voxels one grid may hold.
 *
 * The ceiling is memory, not taste: the accumulators the rasterizer needs are
 * sixteen bytes a voxel, so two million is a third of a gigabyte transiently.
 * Two million is also roughly a 126-cube, which is the whole buildable height
 * of a map, so nothing this refuses could have been placed anyway.
 */
export const MAX_GRID_VOXELS = 2_000_000;

/** The most actors one model may produce, matching the picture generator's cap. */
export const MAX_ACTORS = 262_144;

/** Above this the model is legal but slow to build, load and edit. */
export const ACTOR_WARNING_THRESHOLD = 65_536;

/** Voxels along the model's height. 128 is already the map's full height. */
export const MAX_RESOLUTION = 512;

export type UpAxis = "y" | "z";

export const UP_AXIS_LABELS: Record<UpAxis, string> = {
  y: "Y 轴向上（glTF / GLB / FBX 的惯例）",
  z: "Z 轴向上（.vox、多数 OBJ / STL）",
};

export interface ModelOrientation {
  /** Which of the source file's axes points up. */
  upAxis: UpAxis;
  /** Quarter turns about the map's vertical axis, 0-3. */
  yawTurns: number;
  /** Mirror across the map's Y axis, for a model that came out handed wrong. */
  mirror: boolean;
}

/** A model as the planner takes it: triangles, or voxels that were already voxels. */
export type PlanSource =
  | { kind: "mesh"; geometry: ModelGeometry; materials: readonly SurfaceMaterial[] }
  | { kind: "voxels"; voxels: SparseVoxels };

export interface ModelPlanRequest {
  source: PlanSource;
  orientation: ModelOrientation;
  /** The finished figure's height in cells (metres). */
  height: number;
  /** Voxels along that height; the other two axes follow the model's shape. */
  resolution: number;
  /** Anchor cell: the min corner of the figure's footprint, at its feet. */
  origin: { x: number; y: number; z: number };
  /** The blocks a voxel may be made of, in preference order. */
  palette: readonly PaintCandidate[];
  mapping: ToneMapping;
  grid: MapGrid;
  /** Fill what the surface encloses, instead of leaving a shell. */
  solid: boolean;
  /** Merge runs of identically painted voxels into stretched blocks. */
  merge: boolean;
  /** Longest run one block may cover, in voxels; 0 for no limit. */
  maxSpan: number;
  /** Colour levels per channel before solving, 0 for the full 256. */
  levels: number;
  /** Samples at or below this alpha place no voxel; negative ignores alpha. */
  alphaThreshold: number;
}

export interface ModelPlanStats {
  /** Voxels the model occupies, surface and interior together. */
  voxels: number;
  surface: number;
  interior: number;
  /** Blocks the plan places. */
  blocks: number;
  /** Blocks written as compact grid records. */
  compact: number;
  /** Blocks that had to carry their own scale. */
  scaled: number;
  /** Actor bytes the two record sizes add up to. */
  bytes: number;
  /** Distinct block-and-dye combinations the model needed. */
  shades: number;
  /** Voxels whose colour had to be clamped into the palette's range. */
  clipped: number;
  /** Mean absolute per-channel error, over voxels, 0-255. */
  meanError: number;
  maxError: number;
  reachable: [number, number];
  /** How many blocks of each item, most-used first. */
  mix: { itemId: number; count: number }[];
  /** Triangles dropped for having no area. */
  degenerate: number;
}

export interface ModelPlan {
  kind: "model";
  /** One voxel's edge in cells (metres). */
  voxelSize: number;
  /** The voxel grid's dimensions. */
  counts: VoxelGridSize;
  /** Min corner of each block in cells, three per block. */
  mins: Float32Array;
  /** Size of each block in cells, three per block. */
  sizes: Float32Array;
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

export function orientationPermutation(orientation: ModelOrientation): AxisPermutation {
  const turns = ((Math.round(orientation.yawTurns) % 4) + 4) % 4;
  let permutation = BASE_PERMUTATION[orientation.upAxis];
  if (orientation.mirror) permutation = composePermutations(permutation, MIRROR);
  return composePermutations(permutation, YAW[turns]);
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

/* -------------------------------------------------------------------------- *
 * Planning
 * -------------------------------------------------------------------------- */

interface OrientedModel {
  /** Positions in voxel index space, nine per triangle; null for a voxel source. */
  geometry: ModelGeometry | null;
  /** A voxel source already permuted into the map's axes. */
  voxels: SparseVoxels | null;
  counts: VoxelGridSize;
  /** One voxel's edge in cells (metres). */
  voxelSize: number;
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
  permutation: AxisPermutation,
  height: number,
  resolution: number,
): OrientedModel {
  const vertexCount = geometry.triangleCount * 3;
  const positions = new Float32Array(vertexCount * 3);
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    for (let target = 0; target < 3; target += 1) {
      const value = geometry.positions[vertex * 3 + permutation.axis[target]] * permutation.sign[target];
      positions[vertex * 3 + target] = value;
      if (value < low[target]) low[target] = value;
      if (value > high[target]) high[target] = value;
    }
  }
  if (!Number.isFinite(low[0]) || !Number.isFinite(high[2])) throw new Error("模型没有可用的顶点。");

  const modelHeight = high[2] - low[2];
  if (!(modelHeight > 0)) throw new Error("模型高度为 0，无法按高度定分辨率。");
  const unitsPerVoxel = modelHeight / resolution;
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    for (let target = 0; target < 3; target += 1) {
      positions[vertex * 3 + target] = (positions[vertex * 3 + target] - low[target]) / unitsPerVoxel;
    }
  }

  return {
    geometry: { ...geometry, positions },
    voxels: null,
    counts: {
      x: Math.max(1, Math.ceil((high[0] - low[0]) / unitsPerVoxel - 1e-9)),
      y: Math.max(1, Math.ceil((high[1] - low[1]) / unitsPerVoxel - 1e-9)),
      z: resolution,
    },
    voxelSize: height / resolution,
  };
}

function orientModel(request: ModelPlanRequest, permutation: AxisPermutation): OrientedModel {
  const { height, resolution } = request;
  if (request.source.kind === "mesh") return orientMesh(request.source.geometry, permutation, height, resolution);

  const voxels = orientVoxels(request.source.voxels, permutation);
  // A voxel model's own grid is the aspect ratio; at equal resolution the
  // divisor is exactly 1 and the counts come back as the model's own.
  const unitsPerVoxel = voxels.size.z / resolution;
  return {
    geometry: null,
    voxels,
    counts: {
      x: Math.max(1, Math.ceil(voxels.size.x / unitsPerVoxel - 1e-9)),
      y: Math.max(1, Math.ceil(voxels.size.y / unitsPerVoxel - 1e-9)),
      z: resolution,
    },
    voxelSize: height / resolution,
  };
}

/** Round a channel onto `levels` evenly spaced steps, endpoints included. */
function quantizeChannel(value: number, levels: number): number {
  if (levels < 2) return value;
  const step = 255 / (levels - 1);
  return Math.round(Math.round(value / step) * step);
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
function labelVoxels(
  field: VoxelField,
  request: ModelPlanRequest,
): { labels: Int32Array; itemIds: number[]; dyes: Rgb[]; rendered: Rgb[]; clipped: number; errorSum: number; maxError: number } {
  const count = field.size.x * field.size.y * field.size.z;
  const labels = new Int32Array(count).fill(-1);
  const reachable = unionReachableRange(request.palette);
  const bySource = new Map<number, number>();
  const byResult = new Map<number, number>();
  const itemIds: number[] = [];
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
      // ItemIDs reach 0xffff, so the key is arithmetic rather than bit shifts:
      // `itemId << 24` would overflow into the sign bit.
      const resultKey = solved.itemId * 0x1000000 + ((solved.input[0] << 16) | (solved.input[1] << 8) | solved.input[2]);
      const existing = byResult.get(resultKey);
      if (existing === undefined) {
        label = itemIds.length;
        itemIds.push(solved.itemId);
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

  return { labels, itemIds, dyes, rendered, clipped, errorSum, maxError };
}

/**
 * Solve a model into blocks.
 *
 * Throws rather than truncates whenever the answer would not fit -- the grid,
 * the actor cap, the map's own bounds. Every one of those is a number still on
 * screen when it happens, and a silently smaller figure is far worse than a
 * refusal that says which number to lower.
 */
export function planModel(request: ModelPlanRequest): ModelPlan {
  if (!Number.isInteger(request.resolution) || request.resolution < 1 || request.resolution > MAX_RESOLUTION) {
    throw new Error(`分辨率必须是 1 – ${MAX_RESOLUTION} 之间的整数。`);
  }
  if (!(request.height > 0)) throw new Error("模型高度必须大于 0。");
  if (request.palette.length === 0) throw new Error("至少要选择一种方块。");

  const permutation = orientationPermutation(request.orientation);
  const oriented = orientModel(request, permutation);
  const { counts, voxelSize } = oriented;
  const gridVoxels = counts.x * counts.y * counts.z;
  if (gridVoxels > MAX_GRID_VOXELS) {
    throw new Error(`体素网格 ${counts.x} × ${counts.y} × ${counts.z} 共 ${gridVoxels.toLocaleString()} 格，超过上限 ${MAX_GRID_VOXELS.toLocaleString()}，请降低分辨率。`);
  }

  const span = { x: counts.x * voxelSize, y: counts.y * voxelSize, z: counts.z * voxelSize };
  const bounds = checkModelBounds(span, request.origin, request.grid);
  if (!bounds.ok) throw new Error(bounds.message);

  let field = oriented.geometry
    ? voxelizeMesh(
      oriented.geometry,
      request.source.kind === "mesh" ? request.source.materials : [],
      counts,
      { alphaThreshold: request.alphaThreshold, flipWinding: permutationDeterminant(permutation) < 0 },
    )
    : resampleVoxels(oriented.voxels as SparseVoxels, counts);
  if (request.solid) field = fillInterior(field, averageSurfaceColor(field));

  const labelled = labelVoxels(field, request);
  const boxes = mergeVoxelBoxes(counts, labelled.labels, { merge: request.merge, maxSpan: request.maxSpan });
  if (boxes.count > MAX_ACTORS) {
    throw new Error(`需要 ${boxes.count.toLocaleString()} 个方块，超过上限 ${MAX_ACTORS.toLocaleString()}，请降低分辨率或开启合并。`);
  }

  const mins = new Float32Array(boxes.count * 3);
  const sizes = new Float32Array(boxes.count * 3);
  const itemIds = new Uint16Array(boxes.count);
  const dyes = new Uint8Array(boxes.count * 3);
  const rendered = new Uint8Array(boxes.count * 3);
  const compact = new Uint8Array(boxes.count);
  const origin = [request.origin.x, request.origin.y, request.origin.z];
  const mix = new Map<number, number>();
  let compactCount = 0;

  for (let box = 0; box < boxes.count; box += 1) {
    const label = boxes.labels[box];
    const min: Vec3 = [0, 0, 0];
    const size: Vec3 = [0, 0, 0];
    for (let axis = 0; axis < 3; axis += 1) {
      min[axis] = origin[axis] + boxes.mins[box * 3 + axis] * voxelSize;
      size[axis] = boxes.sizes[box * 3 + axis] * voxelSize;
      mins[box * 3 + axis] = min[axis];
      sizes[box * 3 + axis] = size[axis];
      dyes[box * 3 + axis] = labelled.dyes[label][axis];
      rendered[box * 3 + axis] = Math.round(labelled.rendered[label][axis]);
    }
    itemIds[box] = labelled.itemIds[label];
    if (gridCellFor(min, size)) {
      compact[box] = 1;
      compactCount += 1;
    }
    mix.set(itemIds[box], (mix.get(itemIds[box]) ?? 0) + 1);
  }

  const voxels = field.surface + field.interior;
  return {
    kind: "model",
    voxelSize,
    counts,
    mins,
    sizes,
    itemIds,
    dyes,
    rendered,
    compact,
    blocks: boxes.count,
    span,
    stats: {
      voxels,
      surface: field.surface,
      interior: field.interior,
      blocks: boxes.count,
      compact: compactCount,
      scaled: boxes.count - compactCount,
      bytes: compactCount * 38 + (boxes.count - compactCount) * 67,
      shades: labelled.itemIds.length,
      clipped: labelled.clipped,
      meanError: voxels === 0 ? 0 : labelled.errorSum / (voxels * 3),
      maxError: labelled.maxError,
      reachable: unionReachableRange(request.palette),
      mix: [...mix].map(([itemId, count]) => ({ itemId, count })).sort((a, b) => b.count - a.count || a.itemId - b.itemId),
      degenerate: field.degenerate,
    },
  };
}

/**
 * Split a plan into the batches the writer takes.
 *
 * Two, because the two record modes are two different encodings and the writer
 * should not have to guess which one a caller meant. A plan with no scaled
 * blocks emits no scaled batch at all, so the common one-metre case produces
 * exactly the same file the picture generator would.
 */
export function planBatches(plan: ModelPlan): ActorBatch[] {
  const compactCount = plan.stats.compact;
  const scaledCount = plan.stats.scaled;
  const cells = new Uint16Array(compactCount * 3);
  const compactColors = new Uint8Array(compactCount * 3);
  const compactItems = new Uint16Array(compactCount);
  const positions = new Float32Array(scaledCount * 3);
  const scales = new Float32Array(scaledCount * 3);
  const scaledColors = new Uint8Array(scaledCount * 3);
  const scaledItems = new Uint16Array(scaledCount);
  let compactAt = 0;
  let scaledAt = 0;

  for (let box = 0; box < plan.blocks; box += 1) {
    const min: Vec3 = [plan.mins[box * 3], plan.mins[box * 3 + 1], plan.mins[box * 3 + 2]];
    const size: Vec3 = [plan.sizes[box * 3], plan.sizes[box * 3 + 1], plan.sizes[box * 3 + 2]];
    if (plan.compact[box]) {
      const cell = gridCellFor(min, size) as Vec3;
      for (let axis = 0; axis < 3; axis += 1) {
        cells[compactAt * 3 + axis] = cell[axis];
        compactColors[compactAt * 3 + axis] = plan.dyes[box * 3 + axis];
      }
      compactItems[compactAt] = plan.itemIds[box];
      compactAt += 1;
      continue;
    }
    const location = boxLocation(min, size);
    const scale = boxScale(size);
    for (let axis = 0; axis < 3; axis += 1) {
      positions[scaledAt * 3 + axis] = location[axis];
      scales[scaledAt * 3 + axis] = scale[axis];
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
  return batches;
}

/**
 * The largest figure, in cells, that still fits at this origin.
 *
 * Height only: the footprint follows from the model's own proportions, so it is
 * not something a user can dial independently, and reporting a limit they
 * cannot act on would be noise.
 */
export function maxModelHeight(origin: { z: number }, grid: MapGrid): number {
  return Math.max(0, grid.z - origin.z);
}

export { CENTIMETRES_PER_CELL, CUBE_ITEM_ID, VOXEL_SURFACE };
export type { SparseVoxels, SurfaceMaterial, ModelGeometry, VoxelGridSize };
