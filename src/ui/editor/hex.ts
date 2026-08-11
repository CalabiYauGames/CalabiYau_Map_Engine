/**
 * Dye bytes as a CSS hex, and back.
 *
 * The stored form is three bytes, because that is what a record holds; every
 * control that edits a colour speaks `#rrggbb`, because that is what
 * `input[type=color]` speaks. Both directions are total: a half-typed hex in
 * the text field reads as white rather than as an error, since the field is
 * edited a character at a time and there is no useful moment to complain.
 */

export function hexOf(color: readonly number[]): string {
  return `#${color.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, "0")).join("")}`;
}

export function bytesOf(hex: string): [number, number, number] {
  const value = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!value) return [255, 255, 255];
  const packed = Number.parseInt(value[1], 16);
  return [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];
}
