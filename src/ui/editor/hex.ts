// 中文：线性染料字节与 CSS 十六进制互转（浏览器取色器走 sRGB）。
/**
 * Quantised linear dye as a CSS hex, and back.
 *
 * The editor keeps each linear channel in one byte so it can hand the writer
 * exactly the value that belongs in the actor's FLinearColor. Browser colour
 * input speaks sRGB, so it is decoded here. Display deliberately mirrors the
 * game's legacy control and writes the linear bytes straight back to hex; it
 * does not apply the inverse transfer. Both directions are total: a half-typed
 * hex reads as white because there is no useful moment to complain.
 */

function srgbToLinear(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function byte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}
// 中文：非法或半截十六进制一律读作白色，避免打断输入。

export function hexOf(color: readonly number[]): string {
  return `#${color.map((channel) => byte(channel).toString(16).padStart(2, "0")).join("")}`;
}

export function bytesOf(hex: string): [number, number, number] {
  const value = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!value) return [255, 255, 255];
  const packed = Number.parseInt(value[1], 16);
  return [
    byte(srgbToLinear(((packed >> 16) & 0xff) / 255) * 255),
    byte(srgbToLinear(((packed >> 8) & 0xff) / 255) * 255),
    byte(srgbToLinear((packed & 0xff) / 255) * 255),
  ];
}
