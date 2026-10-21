/**
 * A light's colour temperature, as Unreal computes it.
 *
 * Two of the three skies drive their sun through one: 晴天 at 4500K and 黄昏 at
 * 3800K. It matters more than it sounds, because `LightColor` is the same
 * near-white `(236, 251, 255)` on all three presets -- every bit of warmth in
 * the game's sunlight comes from this multiplier, and a viewer that ignored it
 * would light a clear afternoon with a very slightly blue lamp.
 *
 * The approximation is Unreal's own (`FLinearColor::MakeFromColorTemperature`):
 * a rational fit to the Planckian locus in the 1960 UCS, converted to xyY at
 * unit luminance and then to linear Rec.709. It is deliberately *not*
 * normalised -- 4500K comes out with a red channel well above one -- because
 * Unreal does not normalise it either, and the extra energy is part of why a
 * warm preset reads as brighter as well as warmer.
 */

// 中文：按开尔文色温计算线性 Rec.709 光照颜色，复刻 Unreal 的算法。

/** Where the fit is valid; Unreal clamps to exactly this range. */
const MIN_KELVIN = 1000;
const MAX_KELVIN = 15000;

// 中文：返回未归一化的 RGB（含亮度），与 Unreal 行为一致。
export function colorTemperature(kelvin: number): [number, number, number] {
  const temperature = Math.min(MAX_KELVIN, Math.max(MIN_KELVIN, kelvin));
  const squared = temperature * temperature;
  const u = (0.860117757 + 1.54118254e-4 * temperature + 1.28641212e-7 * squared)
    / (1 + 8.42420235e-4 * temperature + 7.08145163e-7 * squared);
  const v = (0.317398726 + 4.22806245e-5 * temperature + 4.20481691e-8 * squared)
    / (1 - 2.89741816e-5 * temperature + 1.61456053e-7 * squared);

  const denominator = 2 * u - 8 * v + 4;
  const x = 3 * u / denominator;
  const y = 2 * v / denominator;
  const z = 1 - x - y;

  // At unit luminance, so the returned colour carries brightness as well as hue.
  const tristimulus = [x / y, 1, z / y];
  // XYZ to linear Rec.709, which is the space every light colour here is in.
  const toRGB = [
    3.2404542, -1.5371385, -0.4985314,
    -0.9692660, 1.8760108, 0.0415560,
    0.0556434, -0.2040259, 1.0572252,
  ];
  return [0, 1, 2].map((row) =>
    toRGB[row * 3] * tristimulus[0] + toRGB[row * 3 + 1] * tristimulus[1] + toRGB[row * 3 + 2] * tristimulus[2]
  ) as [number, number, number];
}
