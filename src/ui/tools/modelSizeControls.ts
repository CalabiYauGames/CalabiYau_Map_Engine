// 中文：模型尺寸输入工具：旋转后的轴向换算、比例锁定与地图边界夹取。
import {
  orientationPermutation,
  type ModelOrientation,
  type ModelSize3,
} from "../../tools/modelVoxel/planModel";

export const MODEL_SIZE_AXES = ["x", "y", "z"] as const;
export type ModelSizeAxis = typeof MODEL_SIZE_AXES[number];

export interface ModelSizeLimits {
  /** Smallest accepted value. It must itself be positive. */
  minimum?: number;
  /** Independent map-space limits for X/Y/Z. */
  maximum?: ModelSize3;
}

export interface ModelSizeEditOptions extends ModelSizeLimits {
  lockAspect: boolean;
  /** Stable map-space proportions, normally the latest oriented voxel counts. */
  aspect: ModelSize3;
}

const DEFAULT_MINIMUM = 0.01;
const NO_MAXIMUM: ModelSize3 = { x: Infinity, y: Infinity, z: Infinity };

function finitePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function minimumOf(value: number | undefined): number {
  return finitePositive(value ?? DEFAULT_MINIMUM, DEFAULT_MINIMUM);
}

function maximumOf(value: number, minimum: number): number {
  if (value === Infinity) return value;
  return Math.max(minimum, finitePositive(value, minimum));
}

function sourceAxisSizes(size: ModelSize3, orientation: ModelOrientation): [number, number, number] {
  const permutation = orientationPermutation(orientation);
  const target = [size.x, size.y, size.z] as const;
  const source: [number, number, number] = [0, 0, 0];
  for (let axis = 0; axis < 3; axis += 1) source[permutation.axis[axis]] = target[axis];
  return source;
}

/** Apply an orientation's axis permutation to source-local extents. Signs do not affect size. */
export function orientedModelSize(source: ModelSize3, orientation: ModelOrientation): ModelSize3 {
  const permutation = orientationPermutation(orientation);
  const values = [source.x, source.y, source.z] as const;
  return {
    x: values[permutation.axis[0]],
    y: values[permutation.axis[1]],
    z: values[permutation.axis[2]],
  };
}

/**
 * Keep dimensions attached to the same source axes while changing orientation.
 *
 * The old permutation is inverted first, then the new one is applied. This is
 * important after several turns: swapping the currently visible width/height
 * alone cannot recover which source axis each value belongs to.
 */
export function reorientModelSize(
  current: ModelSize3,
  from: ModelOrientation,
  to: ModelOrientation,
): ModelSize3 {
  const [x, y, z] = sourceAxisSizes(current, from);
  return orientedModelSize({ x, y, z }, to);
}

/** Clamp all dimensions to positive finite values and their independent map limits. */
export function clampPositiveSize(
  size: ModelSize3,
  limits: ModelSizeLimits = {},
  fallback: ModelSize3 = { x: DEFAULT_MINIMUM, y: DEFAULT_MINIMUM, z: DEFAULT_MINIMUM },
): ModelSize3 {
  const minimum = minimumOf(limits.minimum);
  const maximum = limits.maximum ?? NO_MAXIMUM;
  const clamp = (axis: ModelSizeAxis): number => {
    const cap = maximumOf(maximum[axis], minimum);
    const safeFallback = finitePositive(fallback[axis], minimum);
    const value = finitePositive(size[axis], safeFallback);
    return Math.min(cap, Math.max(minimum, value));
  };
  return { x: clamp("x"), y: clamp("y"), z: clamp("z") };
}

/**
 * Edit one map-space dimension, optionally scaling all three from a stable ratio.
 *
 * With the ratio locked, the narrowest per-axis maximum wins and uniformly
 * reduces the whole result. The other dimensions never derive from `current`,
 * so repeated edits cannot accumulate rounding or aspect-ratio drift.
 */
export function editModelSizeAxis(
  current: ModelSize3,
  axis: ModelSizeAxis,
  raw: number,
  options: ModelSizeEditOptions,
): ModelSize3 {
  const minimum = minimumOf(options.minimum);
  const maximum = options.maximum ?? NO_MAXIMUM;
  const input = Number.isFinite(raw)
    ? Math.max(minimum, raw)
    : finitePositive(current[axis], minimum);
  const requested = Math.min(
    maximumOf(maximum[axis], minimum),
    input,
  );

  if (!options.lockAspect) {
    return clampPositiveSize({ ...current, [axis]: requested }, { minimum, maximum }, current);
  }

  const aspect = clampPositiveSize(options.aspect, { minimum: Number.EPSILON }, current);
  let lowerFactor = requested / aspect[axis];
  let upperFactor = Infinity;
  for (const candidate of MODEL_SIZE_AXES) {
    const cap = maximumOf(maximum[candidate], minimum);
    lowerFactor = Math.max(lowerFactor, minimum / aspect[candidate]);
    upperFactor = Math.min(upperFactor, cap / aspect[candidate]);
  }
  // A contradictory minimum/maximum cannot preserve the ratio. Prefer the map
  // maximum: exceeding the map is worse than reporting a sub-minimum dimension.
  // 中文：上下限矛盾时优先地图上限，避免生成越界模型。
  const factor = finitePositive(Math.min(lowerFactor, upperFactor), minimum / aspect[axis]);
  return {
    x: aspect.x * factor,
    y: aspect.y * factor,
    z: aspect.z * factor,
  };
}

/**
 * Restore cubic voxels while preserving one map-space dimension.
 *
 * Every visible dimension must honour the same UI minimum, so the axis with
 * the fewest voxels determines the smallest legal shared voxel edge. When the
 * minimum and the available map room contradict each other, the map cap wins:
 * returning an out-of-bounds model would make every subsequent action fail.
 */
export function lockModelSizeToCounts(
  size: ModelSize3,
  counts: ModelSize3,
  maximum: ModelSize3,
  preserveAxis: ModelSizeAxis = "z",
  minimum = DEFAULT_MINIMUM,
): ModelSize3 {
  const safeMinimum = minimumOf(minimum);
  const safeCounts = clampPositiveSize(counts, { minimum: Number.EPSILON }, { x: 1, y: 1, z: 1 });
  const requested = finitePositive(size[preserveAxis], safeMinimum) / safeCounts[preserveAxis];
  const minimumEdge = Math.max(...MODEL_SIZE_AXES.map((axis) => safeMinimum / safeCounts[axis]));
  const maximumEdge = Math.min(...MODEL_SIZE_AXES.map((axis) => {
    const cap = maximum[axis] === Infinity
      ? Infinity
      : finitePositive(maximum[axis], safeMinimum);
    return cap / safeCounts[axis];
  }));
  const edge = Math.min(maximumEdge, Math.max(minimumEdge, requested));
  return {
    x: safeCounts.x * edge,
    y: safeCounts.y * edge,
    z: safeCounts.z * edge,
  };
}

/** A target size whose X/Y/Z voxels are each exactly one map cell wide. */
export function unitVoxelModelSize(counts: ModelSize3): ModelSize3 {
  const count = (value: number): number => Math.max(1, Math.round(value) || 1);
  return { x: count(counts.x), y: count(counts.y), z: count(counts.z) };
}

/** Whether the exact one-cell-per-voxel size fits in the current map room. */
export function unitVoxelModelSizeFits(counts: ModelSize3, maximum: ModelSize3): boolean {
  const required = unitVoxelModelSize(counts);
  return MODEL_SIZE_AXES.every((axis) => required[axis] <= maximum[axis] + 1e-6);
}
