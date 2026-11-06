// CSS colour controls encode sRGB; native dye stays linear everywhere else.

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function byte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function linearToSrgb(value: number): number {
  const channel = Math.max(0, Math.min(1, value));
  return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
}

export function hexOf(color: readonly number[]): string {
  return `#${color.map((channel) => byte(linearToSrgb(channel) * 255).toString(16).padStart(2, "0")).join("")}`;
}

export function linearOf(hex: string): [number, number, number] {
  const value = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!value) return [1, 1, 1];
  const packed = Number.parseInt(value[1], 16);
  return [
    Math.fround(srgbToLinear(((packed >> 16) & 0xff) / 255)),
    Math.fround(srgbToLinear(((packed >> 8) & 0xff) / 255)),
    Math.fround(srgbToLinear((packed & 0xff) / 255)),
  ];
}

/** Hue in degrees [0, 360), saturation and value in [0, 1], over sRGB. */
export interface Hsv {
  h: number;
  s: number;
  v: number;
}

// 中文：HSV（基于 sRGB 编码值）转十六进制，与色盘 CSS 渐变的混合方式一致。
export function hexOfHsv({ h, s, v }: Hsv): string {
  const hue = ((h % 360) + 360) % 360;
  const channel = (n: number): number => {
    const k = (n + hue / 60) % 6;
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1));
  };
  return `#${[channel(5), channel(3), channel(1)].map((value) => byte(value * 255).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The HSV of a hex colour.
 *
 * Grey and black have no hue of their own, so `keepHue` is returned for them:
 * dragging brightness to zero and back must not snap the wheel to red.
 */
// 中文：十六进制转 HSV；灰色/黑色没有色相时沿用传入的色相（饱和度同理）。
export function hsvOfHex(hex: string, keep: Partial<Hsv> = {}): Hsv {
  const value = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const packed = value ? Number.parseInt(value[1], 16) : 0xffffff;
  const r = ((packed >> 16) & 0xff) / 255;
  const g = ((packed >> 8) & 0xff) / 255;
  const b = (packed & 0xff) / 255;
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let h = keep.h ?? 0;
  if (delta > 0) {
    const sector = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
    h = (sector * 60 + 360) % 360;
  }
  const s = max === 0 ? keep.s ?? 0 : delta / max;
  return { h, s, v: max };
}

/** sRGB bytes of a hex colour; white for anything malformed. */
export function bytesOfHex(hex: string): [number, number, number] {
  const value = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  const packed = value ? Number.parseInt(value[1], 16) : 0xffffff;
  return [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];
}

/** Hex of sRGB bytes, rounded and clamped. */
export function hexOfBytes(rgb: readonly number[]): string {
  return `#${[0, 1, 2].map((channel) => byte(rgb[channel]).toString(16).padStart(2, "0")).join("")}`;
}

/** HSL of a hex colour: hue in degrees, saturation and lightness in [0, 1]. */
export function hslOfHex(hex: string): { h: number; s: number; l: number } {
  const [r, g, b] = bytesOfHex(hex).map((value) => value / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const delta = max - min;
  if (delta === 0) return { h: 0, s: 0, l };
  const s = delta / (1 - Math.abs(2 * l - 1));
  const sector = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  return { h: (sector * 60 + 360) % 360, s, l };
}

export function hexOfHsl(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number): number => {
    const k = (n + hue / 30) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return hexOfBytes([channel(0) * 255, channel(8) * 255, channel(4) * 255]);
}
