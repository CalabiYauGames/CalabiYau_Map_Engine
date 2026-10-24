export type LinearRgb = [number, number, number];

/** Native dye channels are finite IEEE-754 float32 values, not display bytes. */
export function isFiniteFloat32(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isFinite(Math.fround(value));
}

export function isLinearRgb(value: unknown): value is LinearRgb {
  return Array.isArray(value) && value.length === 3
    && isFiniteFloat32(value[0]) && isFiniteFloat32(value[1]) && isFiniteFloat32(value[2]);
}

export function linearRgb(value: readonly number[]): LinearRgb {
  if (!isLinearRgb(value)) throw new RangeError("Linear RGB must contain three finite float32 values");
  return [Math.fround(value[0]), Math.fround(value[1]), Math.fround(value[2])];
}
