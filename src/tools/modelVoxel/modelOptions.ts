import type { Rgb } from "../imageMap/paintFormula";

/** 0 disables colour reduction; a single level cannot preserve both endpoints. */
export function normalizeColorLevels(levels: number): number {
  const rounded = Number.isFinite(levels) ? Math.round(levels) : 0;
  return rounded < 2 ? 0 : rounded;
}

/** Round a channel onto evenly spaced steps, endpoints included. */
export function quantizeChannel(value: number, levels: number): number {
  const normalized = normalizeColorLevels(levels);
  if (normalized === 0) return value;
  const step = 255 / (normalized - 1);
  return Math.round(Math.round(value / step) * step);
}

export function quantizeRgb(value: Rgb, levels: number): Rgb {
  return [
    quantizeChannel(value[0], levels),
    quantizeChannel(value[1], levels),
    quantizeChannel(value[2], levels),
  ];
}
