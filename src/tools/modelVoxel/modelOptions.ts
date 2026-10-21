import type { Rgb } from "../imageMap/paintFormula";

// 中文：模型生成的色彩量化选项。

/** 0 disables colour reduction; a single level cannot preserve both endpoints. */
// 中文：颜色级数：0 表示不量化，1 无意义所以归为 0。
export function normalizeColorLevels(levels: number): number {
  const rounded = Number.isFinite(levels) ? Math.round(levels) : 0;
  return rounded < 2 ? 0 : rounded;
}

/** Round a channel onto evenly spaced steps, endpoints included. */
// 中文：将单通道量化到等距台阶（包含两端点）。
export function quantizeChannel(value: number, levels: number): number {
  const normalized = normalizeColorLevels(levels);
  if (normalized === 0) return value;
  const step = 255 / (normalized - 1);
  return Math.round(Math.round(value / step) * step);
}

// 中文：对 RGB 三个通道同时量化。
export function quantizeRgb(value: Rgb, levels: number): Rgb {
  return [
    quantizeChannel(value[0], levels),
    quantizeChannel(value[1], levels),
    quantizeChannel(value[2], levels),
  ];
}
