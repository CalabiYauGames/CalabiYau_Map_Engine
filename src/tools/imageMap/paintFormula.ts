/**
 * Original UGC material equation, evaluated on a representative texture sample:
 * BaseColor = saturate(C * (1 - M + M * rawDye * materialTint)).
 * Emission is independent of rawDye. Targets and previews are sRGB bytes;
 * authored dye is an unquantized linear float32 triple, never a display byte.
 * This material-space solve does not predict directional lighting or exposure.
 */

// 中文：在线性材质空间计算原始浮点染色，预览输出 sRGB。

export type Rgb = [number, number, number];

/** How much of a block's surface accepts dye; 1 is fully dyeable. */
export type Mask = number;

// 中文：方块的涂装属性：自身基色与可染遮罩 M。
export interface PaintBlockSurface {
  /** Representative unmodified texture sample, in sRGB bytes. */
  base: Rgb;
  /** Representative dye-mask alpha, 0-1. */
  mask: Mask;
  /** Linear Diffuse_Color multiplier. */
  tint?: Rgb;
  /** Independent linear emission at the representative texture sample. */
  emissive?: Rgb;
}

const MAX_FLOAT32 = 3.4028234663852886e38;

export function srgbByteToLinear(value: number): number {
  const c = clamp01(value / 255);
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgbByte(value: number): number {
  const c = clamp01(value);
  if (c === 1) return 255;
  return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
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

/** Material-space preview of one raw linear dye component. */
export function applyPaintChannel(base: number, mask: Mask, input: number, tint = 1, emissive = 0): number {
  const c = srgbByteToLinear(base);
  const m = clamp01(mask);
  const albedo = clamp01(c * (1 - m + m * input * tint));
  return linearToSrgbByte(albedo + Math.max(0, emissive));
}

/** Representative material-space preview, before scene lighting and exposure. */
// 中文：整块方块染色后的颜色，供预览使用。
export function applyPaint(surface: PaintBlockSurface, input: Rgb): Rgb {
  return [
    applyPaintChannel(surface.base[0], surface.mask, input[0], surface.tint?.[0], surface.emissive?.[0]),
    applyPaintChannel(surface.base[1], surface.mask, input[1], surface.tint?.[1], surface.emissive?.[1]),
    applyPaintChannel(surface.base[2], surface.mask, input[2], surface.tint?.[2], surface.emissive?.[2]),
  ];
}

/**
 * The darkest and brightest this channel can be made, inclusive.
 *
 * A zero mask collapses the two: the block simply is its base colour and no
 * picture can be painted on it at all.
 */
// 中文：该通道可达的最暗与最亮值（含端点）。
export function reachableChannel(base: number, mask: Mask, tint = 1, emissive = 0): [number, number] {
  const first = applyPaintChannel(base, mask, -MAX_FLOAT32, tint, emissive);
  const last = applyPaintChannel(base, mask, MAX_FLOAT32, tint, emissive);
  return [Math.min(first, last), Math.max(first, last)];
}

/**
 * The dye that gets closest to `target` on one channel.
 *
 * Saturation is inverted before independent emission is added. Float32 is the
 * native precision; no integer color quantization or artificial dye ceiling is
 * introduced. Negative dye can cancel the undyed term when the mask is partial.
 */
// 中文：反解原始线性 Float32 染色，并标记目标是否超出材质可达范围。
export function solvePaintChannel(
  base: number, mask: Mask, target: number, tint = 1, emissive = 0,
): { input: number; clipped: boolean } {
  const m = clamp01(mask);
  const c = srgbByteToLinear(base);
  if (m === 0 || c === 0 || tint === 0) {
    const rendered = applyPaintChannel(base, mask, 1, tint, emissive);
    return { input: 1, clipped: Math.abs(rendered - target) > 0.5 };
  }
  const emission = Math.max(0, emissive);
  const wanted = srgbByteToLinear(target) - emission;
  const albedo = clamp01(wanted);
  const exact = (albedo / c - (1 - m)) / (m * tint);
  const input = Math.fround(Math.max(-MAX_FLOAT32, Math.min(MAX_FLOAT32, exact)));
  const rendered = applyPaintChannel(base, mask, input, tint, emissive);
  const [low, high] = reachableChannel(base, mask, tint, emissive);
  return { input, clipped: target < low - 1e-7 || target > high + 1e-7 || Math.abs(rendered - target) > 0.5 };
}

export interface SolvedPixel {
  /** Raw linear float32 dye to store on the actor. */
  input: Rgb;
  /** Representative sRGB material preview, without lighting and exposure. */
  rendered: Rgb;
  /** A channel had to be clamped: the target colour is outside the block's range. */
  clipped: boolean;
}

/** The dye that gets closest to `target`, and what it will really look like. */
// 中文：反解三通道染料，同时给出实际渲染颜色。
export function solvePaint(surface: PaintBlockSurface, target: Rgb): SolvedPixel {
  const channels = [0, 1, 2].map((channel) => solvePaintChannel(
    surface.base[channel], surface.mask, target[channel], surface.tint?.[channel], surface.emissive?.[channel],
  ));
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
 * contrast when independent emission prevents a material from reaching black.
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
  for (let channel = 0; channel < 3; channel += 1) {
    const [channelLow, channelHigh] = reachableChannel(
      surface.base[channel], surface.mask, surface.tint?.[channel], surface.emissive?.[channel],
    );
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
 * Independent emission and zero/undyeable texture channels can restrict a
 * material's reachable range. Rank candidates by the actual forward result.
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
    // Float32 inverse rounding must not defeat the palette's tie preference.
    if (error < bestError - 1e-8) {
      bestError = error;
      best = { ...solved, itemId: candidate.itemId };
    }
  }
  return best as ChosenPixel;
}
