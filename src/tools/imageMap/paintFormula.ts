/**
 * The paint model: what a dyed block actually looks like, and what to dye it.
 *
 * The game does not show the colour you pick. It shows
 *
 *     final = base * [ (1 - M) + M * (input / 255)^(1/2) ]
 *
 * per channel, where `base` is the block's own untinted colour and `M` is how
 * much of the surface the dye is allowed to reach -- its material mask. A block
 * at M = 1 is fully dyeable and only bends the value through the square root; a
 * snow block at M = 0.48 keeps 52% of its own colour no matter what, so the
 * darkest it can ever be is 52% of `base`.
 *
 * Converting a picture therefore means inverting this per channel, and being
 * honest about the part of the picture that has nowhere to land: outside
 * `[base * (1 - M), base]` no dye exists, and the only choices are to clip or to
 * compress the whole image into the range first.
 *
 * Everything here works in 0-255 display bytes, the same space the in-game
 * colour picker and an sRGB image both use. No linearisation: the square root
 * in the formula already is the game's encoding, and applying another gamma on
 * top of it would be inventing a step the measurement does not show.
 */

// 中文：涂装公式——前向模拟染色结果，反向求解所需染料字节。

export type Rgb = [number, number, number];

/** How much of a block's surface accepts dye; 1 is fully dyeable. */
export type Mask = number;

// 中文：方块的涂装属性：自身基色与可染遮罩 M。
export interface PaintBlockSurface {
  /** The block's own colour with no dye applied, 0-255 per channel. */
  base: Rgb;
  /** Material mask M, 0-1. */
  mask: Mask;
}

// 中文：捏入 0–255 并取整，非法值归零。
export function clampByte(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 255 ? 255 : Math.round(value);
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** What one channel looks like in game after being dyed with `input`. */
// 中文：单通道的染色结果；对应游戏里的 base*[(1-M)+M*sqrt(input/255)]。
export function applyPaintChannel(base: number, mask: Mask, input: number): number {
  return base * (1 - mask + mask * Math.sqrt(clamp01(input / 255)));
}

/** What the whole block looks like in game; the forward direction, for previews. */
// 中文：整块方块染色后的颜色，供预览使用。
export function applyPaint(surface: PaintBlockSurface, input: Rgb): Rgb {
  return [
    applyPaintChannel(surface.base[0], surface.mask, input[0]),
    applyPaintChannel(surface.base[1], surface.mask, input[1]),
    applyPaintChannel(surface.base[2], surface.mask, input[2]),
  ];
}

/**
 * The darkest and brightest this channel can be made, inclusive.
 *
 * A zero mask collapses the two: the block simply is its base colour and no
 * picture can be painted on it at all.
 */
// 中文：该通道可达的最暗与最亮值（含端点）。
export function reachableChannel(base: number, mask: Mask): [number, number] {
  return [base * (1 - clamp01(mask)), base];
}

/**
 * The dye that gets closest to `target` on one channel.
 *
 * Returns the raw solution before clamping alongside the byte actually used, so
 * a caller can tell "this pixel was reproduced" from "this pixel was the
 * nearest thing available".
 *
 * Note that an exact hit is often impossible even well inside the reachable
 * range. The dye is an integer and the square root compresses the dark end
 * hard: on a fully dyeable white block, dye 0 renders 0 and dye 1 already
 * renders 16, so nothing between them exists. What this returns is the closest
 * of the dyes that do.
 */
// 中文：反解单通道最接近目标值的染料字节，并标记是否被限制。
export function solvePaintChannel(base: number, mask: Mask, target: number): { input: number; clipped: boolean } {
  const m = clamp01(mask);
  // An undyeable or black block has no solution; 0 is as good an answer as any.
  if (m <= 0 || base <= 0) return { input: 0, clipped: target !== base };
  const root = (target / base - (1 - m)) / m;
  if (root <= 0) return { input: 0, clipped: target < base * (1 - m) - 0.5 };
  if (root >= 1) return { input: 255, clipped: target > base + 0.5 };
  // Choose between the two neighbouring dyes by what they render to, not by
  // which the algebraic solution is nearer. Rounding the dye instead would take
  // the wrong side of that sixteen-level gap for most of the range it spans,
  // and the dark end of a picture is exactly where it shows.
  const exact = 255 * root * root;
  const low = Math.floor(exact);
  const high = Math.min(255, low + 1);
  const nearer = Math.abs(applyPaintChannel(base, m, low) - target) <= Math.abs(applyPaintChannel(base, m, high) - target);
  return { input: nearer ? low : high, clipped: false };
}

export interface SolvedPixel {
  /** The dye bytes to store on the actor. */
  input: Rgb;
  /** What that dye will actually look like in game. */
  rendered: Rgb;
  /** A channel had to be clamped: the target colour is outside the block's range. */
  clipped: boolean;
}

/** The dye that gets closest to `target`, and what it will really look like. */
// 中文：反解三通道染料，同时给出实际渲染颜色。
export function solvePaint(surface: PaintBlockSurface, target: Rgb): SolvedPixel {
  const channels = [0, 1, 2].map((channel) => solvePaintChannel(surface.base[channel], surface.mask, target[channel]));
  const input: Rgb = [channels[0].input, channels[1].input, channels[2].input];
  return {
    input,
    rendered: applyPaint(surface, input),
    clipped: channels.some((channel) => channel.clipped),
  };
}

/**
 * What to do with colours the block cannot make.
 *
 * `clip` keeps every reachable colour exact and flattens the rest, which is
 * right when most of the picture already fits. `fit` rescales the whole image
 * into the reachable band first, which loses absolute colour but keeps the
 * contrast that makes a picture readable -- on a snow block, where the bottom
 * 52% of the range does not exist, clipping alone turns every shadow into one
 * flat grey.
 */
// 中文：不可达颜色的处理方式：裁剪或整体拉伸到可达区间。
export type ToneMapping = "clip" | "fit";

/**
 * Pull `value` into `[low, high]` proportionally rather than by clamping.
 *
 * Applied per channel with the same band on all three, so a neutral grey stays
 * neutral instead of drifting towards the block's own hue.
 */
// 中文：按比例将值拉入区间，而不是直接裁切。
export function fitToRange(value: number, low: number, high: number): number {
  if (high <= low) return low;
  return low + (clamp01(value / 255) * (high - low));
}

/**
 * The band all three channels share, used by `fit`.
 *
 * The tightest of the three: a band any one channel cannot reach is not a band
 * the picture can be mapped into without shifting its hue.
 */
// 中文：三通道共同的可达区间（取最窄交集）。
export function sharedReachableRange(surface: PaintBlockSurface): [number, number] {
  let low = 0;
  let high = 255;
  for (const base of surface.base) {
    const [channelLow, channelHigh] = reachableChannel(base, surface.mask);
    low = Math.max(low, channelLow);
    high = Math.min(high, channelHigh);
  }
  return [low, Math.max(low, high)];
}

/** Solve one pixel under a tone mapping. */
export function solveMapped(surface: PaintBlockSurface, target: Rgb, mapping: ToneMapping, range: [number, number]): SolvedPixel {
  if (mapping === "clip") return solvePaint(surface, target);
  const fitted: Rgb = [
    fitToRange(target[0], range[0], range[1]),
    fitToRange(target[1], range[0], range[1]),
    fitToRange(target[2], range[0], range[1]),
  ];
  return solvePaint(surface, fitted);
}

/** One block that may be used for a pixel: which item, and how it takes dye. */
export interface PaintCandidate {
  itemId: number;
  surface: PaintBlockSurface;
}

/**
 * The widest band any candidate reaches.
 *
 * With a mixed palette `fit` has to compress into what the palette as a whole
 * can do, not what any one block can: mapping into a snow block's narrow band
 * would throw away the darks a structural block was standing by to cover.
 */
// 中文：多种候选方块可达区间的并集，用于混合调色板。
export function unionReachableRange(candidates: readonly PaintCandidate[]): [number, number] {
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const [candidateLow, candidateHigh] = sharedReachableRange(candidate.surface);
    low = Math.min(low, candidateLow);
    high = Math.max(high, candidateHigh);
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) return [0, 255];
  return [low, Math.max(low, high)];
}

/** How far a rendered colour misses its target, summed over the channels. */
function squaredError(rendered: Rgb, target: Rgb): number {
  let sum = 0;
  for (let channel = 0; channel < 3; channel += 1) {
    const delta = rendered[channel] - target[channel];
    sum += delta * delta;
  }
  return sum;
}

export interface ChosenPixel extends SolvedPixel {
  /** The candidate that reproduced the target most closely. */
  itemId: number;
}

/**
 * Pick the block that gets closest to `target`, and the dye to give it.
 *
 * One block can only ever reach colours between `base * (1 - M)` and `base`, so
 * a single-block picture is stuck inside one narrow box of colour space. Given
 * several blocks the reachable set is the union of their boxes, which is what
 * makes a mixed palette worth the trouble: a snow block cannot go dark and a
 * brown block cannot go blue, but between them they cover both.
 *
 * Ties go to the earlier candidate, so an ordered palette is also a preference
 * order -- useful when two blocks can both hit a colour exactly and one of them
 * is the cheaper or more plentiful one to build with.
 */
// 中文：在候选方块中选误差最小的一块，并给出其染料。
export function solveBest(
  candidates: readonly PaintCandidate[],
  target: Rgb,
  mapping: ToneMapping,
  range: [number, number],
): ChosenPixel {
  if (candidates.length === 0) throw new Error("solveBest needs at least one candidate block");
  let best: ChosenPixel | null = null;
  let bestError = Number.POSITIVE_INFINITY;
  // `fit` moves the goalposts before anyone shoots, so the comparison has to
  // be against the same fitted colour every candidate is aiming at.
  const aim: Rgb = mapping === "fit"
    ? [fitToRange(target[0], range[0], range[1]), fitToRange(target[1], range[0], range[1]), fitToRange(target[2], range[0], range[1])]
    : target;
  for (const candidate of candidates) {
    const solved = solvePaint(candidate.surface, aim);
    const error = squaredError(solved.rendered, aim);
    if (error < bestError) {
      bestError = error;
      best = { ...solved, itemId: candidate.itemId };
    }
  }
  return best as ChosenPixel;
}
