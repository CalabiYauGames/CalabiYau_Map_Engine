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
