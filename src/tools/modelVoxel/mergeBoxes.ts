/**
 * Collapse a labelled voxel grid into as few boxes as it takes.
 *
 * This is what the game's scalable blocks buy. One voxel per actor is honest
 * and unusable: a 96-tall figure at a quarter of a metre is a quarter of a
 * million records, which is larger than any map anyone has been seen to build.
 * The same figure as stretched blocks -- one actor per run of identically
 * painted voxels -- is routinely five to twenty times smaller, and every box it
 * emits is still a block the game already knows how to draw.
 *
 * Greedy rather than optimal. Finding the minimum box cover of a 3D region is
 * NP-hard, and the greedy sweep is the standard answer: grow along X as far as
 * the label holds, then try to carry that whole row along Y, then carry that
 * whole slab along Z. Growing in that order is what makes both of the shapes a
 * figure is actually made of come out as one box -- a limb is a column that
 * fails to grow on two axes and runs on the third, a flat panel is the reverse.
 *
 * `labels` is the whole decision. Two voxels merge exactly when they carry the
 * same label, so whatever the caller packs into it -- item and dye, here --
 * is the definition of "the same block".
 */

import type { VoxelGridSize } from "./voxelize";

// 中文：把带标签的体素网格贪心合并为尽量少的拉伸盒。

// 中文：合并结果：每个盒的最小角、尺寸与共享标签。
export interface BoxSet {
  /** Voxel min corner, three per box. */
  mins: Int32Array;
  /** Voxel counts, three per box. */
  sizes: Int32Array;
  /** The label every voxel in the box shares. */
  labels: Int32Array;
  count: number;
}

// 中文：合并选项：跨度上限、是否合并与按标签的尺寸限制。
export interface MergeOptions {
  /**
   * Longest run, in voxels, any box may cover on one axis; 0 for no limit.
   *
   * Not a format limit -- a mode 2 record's scale is a float and holds anything
   * -- but the game's own editor stretches a block by at most `MaxExtendTile`
   * cells, so a map full of blocks longer than that is in territory only the
   * file writer has ever visited. The knob exists so that turns into a setting
   * rather than a rebuild.
   */
  maxSpan?: number;
  /** Off, every occupied voxel becomes its own box. */
  merge?: boolean;
  /** Labels whose native transform mode can persist a stretched box. */
  mergeableLabels?: Uint8Array;
  /** Labels that still stretch when the ordinary merge switch is off. */
  forceMergeLabels?: ArrayLike<number>;
  /**
   * Optional per-label, per-axis span limits in flat XYZ order.
   *
   * Label `n` reads indices `n * 3` through `n * 3 + 2`. Positive values
   * further restrict `maxSpan`; zero, negative, and missing values add no
   * limit. This lets callers honour format-specific scale ranges without
   * reducing the span available to labels that can represent larger boxes.
   */
  maxSpansByLabel?: ArrayLike<number>;
  /** Stop before producing more boxes than the map actor budget permits. */
  maxBoxes?: number;
}

function positiveSpan(value: number | undefined): number {
  return value !== undefined && value > 0 ? Math.floor(value) : Number.MAX_SAFE_INTEGER;
}

function boxLimit(value: number | undefined): number {
  if (value === undefined || value === Number.POSITIVE_INFINITY) return Number.MAX_SAFE_INTEGER;
  if (!Number.isFinite(value) || value < 0) throw new Error("maxBoxes must be a non-negative finite number");
  return Math.floor(value);
}

/**
 * Greedily cover every labelled voxel with axis-aligned boxes.
 *
 * The result partitions the occupied set exactly: every occupied voxel is in
 * one box, no box holds an empty or differently labelled voxel, and no two
 * boxes overlap. With `merge: false`, labels not listed in `forceMergeLabels`
 * use the degenerate one-box-per-voxel cover.
 */
// 中文：贪心扫描：先沿 X 生长，再 Y，再 Z，保证无重叠且完全划分。
export function mergeVoxelBoxes(size: VoxelGridSize, labels: Int32Array, options: MergeOptions = {}): BoxSet {
  const merge = options.merge !== false;
  const globalLimit = positiveSpan(options.maxSpan);
  const strideY = size.x;
  const strideZ = size.x * size.y;
  const total = strideZ * size.z;
  if (labels.length < total) throw new Error("label array is smaller than the voxel grid");

  let occupied = 0;
  for (let index = 0; index < total; index += 1) if (labels[index] >= 0) occupied += 1;

  const maximumBoxes = boxLimit(options.maxBoxes);
  let capacity = Math.min(occupied, maximumBoxes, 4096);
  let mins = new Int32Array(capacity * 3);
  let sizes = new Int32Array(capacity * 3);
  let boxLabels = new Int32Array(capacity);
  const taken = new Uint8Array(total);
  let count = 0;

  const ensureCapacity = (): void => {
    if (count < capacity) return;
    const nextCapacity = Math.min(occupied, maximumBoxes, Math.max(1, capacity * 2));
    if (nextCapacity <= capacity) return;
    const nextMins = new Int32Array(nextCapacity * 3);
    const nextSizes = new Int32Array(nextCapacity * 3);
    const nextLabels = new Int32Array(nextCapacity);
    nextMins.set(mins);
    nextSizes.set(sizes);
    nextLabels.set(boxLabels);
    mins = nextMins;
    sizes = nextSizes;
    boxLabels = nextLabels;
    capacity = nextCapacity;
  };

  const free = (index: number, label: number): boolean => taken[index] === 0 && labels[index] === label;

  for (let z = 0; z < size.z; z += 1) {
    for (let y = 0; y < size.y; y += 1) {
      for (let x = 0; x < size.x; x += 1) {
        const start = x + y * strideY + z * strideZ;
        const label = labels[start];
        if (label < 0 || taken[start]) continue;
        if (count >= maximumBoxes) {
          throw new Error(`需要至少 ${(count + 1).toLocaleString()} 个方块，超过上限 ${maximumBoxes.toLocaleString()}，请降低分辨率或开启合并。`);
        }
        ensureCapacity();

        let width = 1;
        let height = 1;
        let depth = 1;
        const mergeLabel = merge || (options.forceMergeLabels?.[label] ?? 0) !== 0;
        if (mergeLabel && (options.mergeableLabels?.[label] ?? 1) !== 0) {
          const spanOffset = label * 3;
          const widthLimit = Math.min(globalLimit, positiveSpan(options.maxSpansByLabel?.[spanOffset]));
          const heightLimit = Math.min(globalLimit, positiveSpan(options.maxSpansByLabel?.[spanOffset + 1]));
          const depthLimit = Math.min(globalLimit, positiveSpan(options.maxSpansByLabel?.[spanOffset + 2]));

          while (x + width < size.x && width < widthLimit && free(start + width, label)) width += 1;

          grow: while (y + height < size.y && height < heightLimit) {
            const row = start + height * strideY;
            for (let step = 0; step < width; step += 1) if (!free(row + step, label)) break grow;
            height += 1;
          }

          stack: while (z + depth < size.z && depth < depthLimit) {
            const slab = start + depth * strideZ;
            for (let row = 0; row < height; row += 1) {
              for (let step = 0; step < width; step += 1) {
                if (!free(slab + row * strideY + step, label)) break stack;
              }
            }
            depth += 1;
          }
        }

        for (let dz = 0; dz < depth; dz += 1) {
          for (let dy = 0; dy < height; dy += 1) {
            const row = start + dz * strideZ + dy * strideY;
            for (let dx = 0; dx < width; dx += 1) taken[row + dx] = 1;
          }
        }

        mins[count * 3] = x;
        mins[count * 3 + 1] = y;
        mins[count * 3 + 2] = z;
        sizes[count * 3] = width;
        sizes[count * 3 + 1] = height;
        sizes[count * 3 + 2] = depth;
        boxLabels[count] = label;
        count += 1;
      }
    }
  }

  return {
    mins: mins.subarray(0, count * 3),
    sizes: sizes.subarray(0, count * 3),
    labels: boxLabels.subarray(0, count),
    count,
  };
}
