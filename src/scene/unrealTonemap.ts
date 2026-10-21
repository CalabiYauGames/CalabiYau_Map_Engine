// 中文：复刻 Unreal 色调映射：曝光、ACES 色空间分级、胶片曲线。

/**
 * Unreal's tonemapper, as the game's own post-process volumes configure it.
 *
 * This is the last thing between the lit scene and the screen, and it is the
 * single largest reason a faithfully lit map still did not look like the game:
 * three's own curves are neither the shape nor the colour space Unreal grades
 * in. What the levels ask for is Unreal's filmic curve with `FilmShoulder` and
 * `FilmWhiteClip` both pushed to 1 -- a far longer, softer highlight rolloff
 * than the ACES default of 0.26 and 0.04 -- plus a 5% contrast lift, and none
 * of that is expressible as a choice between three's presets.
 *
 * The pipeline is Unreal's, in order:
 *
 *   exposure -> sRGB to ACEScg (AP1) -> colour grading, per tonal range
 *            -> the film curve, in AP1 -> back to sRGB
 *
 * Two things are deliberately *not* here. The vignette multiplies the scene
 * before any of this and so belongs to the pass that composites the glow
 * (`unrealBloom.ts`), and the eye adaptation is folded into the exposure scalar
 * below, because every level that states anything states a locked exposure.
 *
 * The GLSL below is compiled by exactly one material -- the output pass at the
 * end of the post chain -- which is why every number a level states can be a
 * literal. Grading inside the scene's own materials was the obvious alternative
 * and is a trap: three caches shader programs by a key that cannot see a chunk
 * being swapped underneath it, so changing preset would leave everything
 * already compiled grading through the previous curve.
 */

import type { EnvironmentGradingTerms, EnvironmentPostProcess } from "../api/contracts";

/** The film curve's five parameters, which is all `filmToneMap` needs. */
export type FilmCurve = EnvironmentPostProcess["film"];
export type GradingSettings = EnvironmentPostProcess["grading"];

/**
 * ACES' colour spaces, and the way between them.
 *
 * Unreal grades and tone maps in ACEScg (AP1) rather than in sRGB, which is not
 * cosmetic: a per-channel curve applied in sRGB primaries skews hue as it
 * compresses, and the whole point of a wide working space is that it does not.
 *
 * The matrices are derived from the primaries rather than transcribed, which is
 * worth the forty lines below. Published ACES matrices are quoted to five
 * decimals and are not quite each other's inverses at that precision -- and a
 * round trip that is not the identity puts a faint tint on every neutral
 * surface in the map, which is exactly the kind of error that survives review
 * and then has to be found on screen. Unreal builds them the same way, from the
 * same three sets of primaries and the same Bradford adaptation.
 */
type Matrix3 = readonly number[];

function multiply(left: Matrix3, right: Matrix3): number[] {
  const out = new Array<number>(9).fill(0);
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      let sum = 0;
      for (let index = 0; index < 3; index += 1) sum += left[row * 3 + index] * right[index * 3 + column];
      out[row * 3 + column] = sum;
    }
  }
  return out;
}

function invert(matrix: Matrix3): number[] {
  const [a, b, c, d, e, f, g, h, i] = matrix;
  const determinant = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    (e * i - f * h) / determinant, (c * h - b * i) / determinant, (b * f - c * e) / determinant,
    (f * g - d * i) / determinant, (a * i - c * g) / determinant, (c * d - a * f) / determinant,
    (d * h - e * g) / determinant, (b * g - a * h) / determinant, (a * e - b * d) / determinant,
  ];
}

function apply(matrix: Matrix3, vector: readonly number[]): number[] {
  return [0, 1, 2].map((row) =>
    matrix[row * 3] * vector[0] + matrix[row * 3 + 1] * vector[1] + matrix[row * 3 + 2] * vector[2]
  );
}

/** A chromaticity pair as the tristimulus of a unit-luminance colour. */
function tristimulus([x, y]: readonly [number, number]): number[] {
  return [x / y, 1, (1 - x - y) / y];
}

/**
 * The matrix taking one set of primaries' RGB to XYZ.
 *
 * The columns are the primaries' own tristimulus values, each scaled so that
 * `(1, 1, 1)` lands exactly on the white point -- which is the definition of
 * an RGB space and the only place the white point enters.
 */
function rgbToXyz(
  red: readonly [number, number],
  green: readonly [number, number],
  blue: readonly [number, number],
  white: readonly [number, number],
): number[] {
  const [xr, yr, zr] = tristimulus(red);
  const [xg, yg, zg] = tristimulus(green);
  const [xb, yb, zb] = tristimulus(blue);
  const columns = [xr, xg, xb, yr, yg, yb, zr, zg, zb];
  const scale = apply(invert(columns), tristimulus(white));
  return [
    xr * scale[0], xg * scale[1], xb * scale[2],
    yr * scale[0], yg * scale[1], yb * scale[2],
    zr * scale[0], zg * scale[1], zb * scale[2],
  ];
}

/** Bradford's cone response, which is the adaptation ACES specifies. */
const BRADFORD = [
  0.8951, 0.2664, -0.1614,
  -0.7502, 1.7135, 0.0367,
  0.0389, -0.0685, 1.0296,
];

/** The matrix moving colours from one white point to another. */
function adapt(from: readonly [number, number], to: readonly [number, number]): number[] {
  const source = apply(BRADFORD, tristimulus(from));
  const destination = apply(BRADFORD, tristimulus(to));
  const ratio = [
    destination[0] / source[0], 0, 0,
    0, destination[1] / source[1], 0,
    0, 0, destination[2] / source[2],
  ];
  return multiply(invert(BRADFORD), multiply(ratio, BRADFORD));
}

const D65: readonly [number, number] = [0.3127, 0.3290];
const ACES_WHITE: readonly [number, number] = [0.32168, 0.33767];

const SRGB_2_XYZ = rgbToXyz([0.64, 0.33], [0.30, 0.60], [0.15, 0.06], D65);
const AP1_2_XYZ = rgbToXyz([0.713, 0.293], [0.165, 0.830], [0.128, 0.044], ACES_WHITE);
// AP0's blue primary sits outside the spectral locus, which is the point of it:
// the gamut is a superset of every real one.
const AP0_2_XYZ = rgbToXyz([0.7347, 0.2653], [0.0, 1.0], [0.0001, -0.0770], ACES_WHITE);

const SRGB_2_AP1 = multiply(invert(AP1_2_XYZ), multiply(adapt(D65, ACES_WHITE), SRGB_2_XYZ));
const AP1_2_SRGB = invert(SRGB_2_AP1);
const AP1_2_AP0 = multiply(invert(AP0_2_XYZ), AP1_2_XYZ);
const AP0_2_AP1 = invert(AP1_2_AP0);

/** Luminance weights in AP1, which every desaturation below is measured with. */
const AP1_RGB2Y = [AP1_2_XYZ[3], AP1_2_XYZ[4], AP1_2_XYZ[5]] as const;

/**
 * The RRT's red modifier, and the two desaturations either side of the curve.
 *
 * These are ACES' own constants rather than anything the game sets, and they
 * are what stops a saturated red from turning orange as it clips. They are
 * named here because they are the only numbers in this file that are neither
 * Unreal's defaults nor a level's.
 */
const RRT_RED_SCALE = 0.82;
const RRT_RED_PIVOT = 0.03;
const RRT_RED_HUE = 0;
const RRT_RED_WIDTH = 135;
const PRE_DESATURATE = 0.96;
const POST_DESATURATE = 0.93;

/** Where the curve is pinned: mid grey in, mid grey out. */
const IN_MATCH = 0.18;
const OUT_MATCH = 0.18;
/** Above this the toe is short enough that mid grey lands on the straight part. */
const TOE_ON_STRAIGHT = 0.8;
/**
 * The darkest value the curve takes a logarithm of.
 *
 * Black is a real input -- most of a night-time frame is very nearly it -- and
 * `log(0)` is negative infinity, which some drivers carry into the toe's
 * exponential as a NaN rather than as the zero the arithmetic implies. Ten
 * decades below mid grey is far past anything a display can show, so clamping
 * there is exact for every value that matters and finite for the one that is
 * not.
 */
const FILM_FLOOR = 1e-10;

type Vector3 = [number, number, number];

function transform(matrix: Matrix3, rgb: Vector3): Vector3 {
  return apply(matrix, rgb) as Vector3;
}

function luma(rgb: Vector3): number {
  return AP1_RGB2Y[0] * rgb[0] + AP1_RGB2Y[1] * rgb[1] + AP1_RGB2Y[2] * rgb[2];
}

/**
 * The curve's own match points, which are the whole of its shape.
 *
 * `FilmSlope` is the gradient of the straight middle in log-log; the toe and
 * the shoulder are logistic curves tangent to it, and these three numbers are
 * where each meets it. Solving for `ToeMatch` rather than choosing it is what
 * keeps mid grey on mid grey whatever the other four parameters do -- which is
 * why a level can push the shoulder from 0.26 to 1 without the whole image
 * changing brightness.
 */
export function filmMatchPoints(film: FilmCurve): {
  toeScale: number;
  shoulderScale: number;
  toeMatch: number;
  straightMatch: number;
  shoulderMatch: number;
} {
  const toeScale = 1 + film.blackClip - film.toe;
  const shoulderScale = 1 + film.whiteClip - film.shoulder;
  let toeMatch: number;
  if (film.toe > TOE_ON_STRAIGHT) {
    toeMatch = (1 - film.toe - OUT_MATCH) / film.slope + Math.log10(IN_MATCH);
  } else {
    const bt = (OUT_MATCH + film.blackClip) / toeScale - 1;
    toeMatch = Math.log10(IN_MATCH) - 0.5 * Math.log((1 + bt) / (1 - bt)) * (toeScale / film.slope);
  }
  const straightMatch = (1 - film.toe) / film.slope - toeMatch;
  const shoulderMatch = film.shoulder / film.slope - straightMatch;
  return { toeScale, shoulderScale, toeMatch, straightMatch, shoulderMatch };
}

/** One channel through the curve, in AP1. */
function filmChannel(value: number, film: FilmCurve, points = filmMatchPoints(film)): number {
  const { toeScale, shoulderScale, toeMatch, straightMatch, shoulderMatch } = points;
  const logColor = Math.log10(Math.max(value, FILM_FLOOR));
  const straight = film.slope * (logColor + straightMatch);
  const toe = -film.blackClip
    + (2 * toeScale) / (1 + Math.exp((-2 * film.slope / toeScale) * (logColor - toeMatch)));
  const shoulder = (1 + film.whiteClip)
    - (2 * shoulderScale) / (1 + Math.exp((2 * film.slope / shoulderScale) * (logColor - shoulderMatch)));
  const low = logColor < toeMatch ? toe : straight;
  const high = logColor > shoulderMatch ? shoulder : straight;
  let t = Math.min(1, Math.max(0, (logColor - toeMatch) / ((shoulderMatch - toeMatch) || 1e-6)));
  if (shoulderMatch < toeMatch) t = 1 - t;
  t = (3 - 2 * t) * t * t;
  return low + (high - low) * t;
}

/**
 * The film curve with ACES' red modifier and desaturations around it.
 *
 * In and out are both AP1: the caller converts, because the grading that
 * precedes this happens in AP1 too and converting twice would be a round trip
 * through sRGB's much smaller gamut.
 */
export function filmToneMap(colorAP1: Vector3, film: FilmCurve): Vector3 {
  const ap0 = transform(AP1_2_AP0, colorAP1);
  const mx = Math.max(ap0[0], ap0[1], ap0[2]);
  const mn = Math.min(ap0[0], ap0[1], ap0[2]);
  const saturation = (Math.max(mx, 1e-10) - Math.max(mn, 1e-10)) / Math.max(mx, 1e-2);
  const hue = ap0[0] === ap0[1] && ap0[1] === ap0[2]
    ? 0
    : ((180 / Math.PI) * Math.atan2(Math.sqrt(3) * (ap0[1] - ap0[2]), 2 * ap0[0] - ap0[1] - ap0[2]) + 360) % 360;
  let centered = hue - RRT_RED_HUE;
  if (centered < -180) centered += 360;
  else if (centered > 180) centered -= 360;
  const edge = Math.min(1, Math.max(0, 1 - Math.abs(2 * centered / RRT_RED_WIDTH)));
  const smooth = edge * edge * (3 - 2 * edge);
  const hueWeight = smooth * smooth;
  ap0[0] += hueWeight * saturation * (RRT_RED_PIVOT - ap0[0]) * (1 - RRT_RED_SCALE);

  const working = transform(AP0_2_AP1, ap0).map((channel) => Math.max(0, channel)) as Vector3;
  const preLuma = luma(working);
  const pre = working.map((channel) => preLuma + (channel - preLuma) * PRE_DESATURATE) as Vector3;
  const points = filmMatchPoints(film);
  const toned = pre.map((channel) => filmChannel(channel, film, points)) as Vector3;
  const postLuma = luma(toned);
  return toned.map((channel) => Math.max(0, postLuma + (channel - postLuma) * POST_DESATURATE)) as Vector3;
}

/** One tonal range's five terms, applied in Unreal's order. */
function colorCorrect(rgb: Vector3, terms: EnvironmentGradingTerms, global: EnvironmentGradingTerms): Vector3 {
  const combine = (key: keyof EnvironmentGradingTerms, channel: number): number =>
    terms[key][channel] * terms[key][3] * global[key][channel] * global[key][3];
  const value = luma(rgb);
  return rgb.map((component, channel) => {
    let result = Math.max(0, value + (component - value) * combine("saturation", channel));
    result = Math.pow(result / 0.18, combine("contrast", channel)) * 0.18;
    result = Math.pow(result, 1 / combine("gamma", channel));
    // The offset is the one term that adds rather than scales, so its `w` is a
    // fourth addend rather than a multiplier -- Unreal spells it this way too.
    return result * combine("gain", channel)
      + terms.offset[channel] + terms.offset[3] + global.offset[channel] + global.offset[3];
  }) as Vector3;
}

/**
 * Grade in AP1, blending the three tonal ranges by luma.
 *
 * Every shipped preset leaves saturation, gamma, gain and offset alone and lifts
 * only contrast, so in practice this is a 5% S-curve about mid grey -- but the
 * whole structure is here because it costs nothing and the alternative is
 * discovering later that one preset moved a term this did not implement.
 */
// 中文：在 AP1 空间按亮度区间（暗部/中间调/高光）混合调色。
export function gradeColor(colorAP1: Vector3, grading: GradingSettings): Vector3 {
  const value = luma(colorAP1);
  const smoothstep = (edge0: number, edge1: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0 || 1e-6)));
    return t * t * (3 - 2 * t);
  };
  const global = grading.ranges.global;
  const shadowWeight = 1 - smoothstep(0, grading.shadowsMax, value);
  const highlightWeight = smoothstep(grading.highlightsMin, 1, value);
  const midWeight = 1 - shadowWeight - highlightWeight;
  const shadows = colorCorrect(colorAP1, grading.ranges.shadows, global);
  const midtones = colorCorrect(colorAP1, grading.ranges.midtones, global);
  const highlights = colorCorrect(colorAP1, grading.ranges.highlights, global);
  return [0, 1, 2].map((channel) =>
    shadows[channel] * shadowWeight + midtones[channel] * midWeight + highlights[channel] * highlightWeight
  ) as Vector3;
}

/** The whole chain, for tests and for anything that has to predict a pixel. */
// 中文：完整链路（曝光→AP1 分级→胶片曲线→回 sRGB），供测试与像素预测使用。
export function unrealToneMap(linearSRGB: Vector3, post: EnvironmentPostProcess, exposure = 1): Vector3 {
  const exposed = linearSRGB.map((channel) => channel * exposure) as Vector3;
  const graded = gradeColor(transform(SRGB_2_AP1, exposed), post.grading);
  return transform(AP1_2_SRGB, filmToneMap(graded, post.film)).map((channel) => Math.max(0, channel)) as Vector3;
}

/**
 * What one stop of exposure the level allows is worth, as a plain multiplier.
 *
 * Unreal divides the scene by the eye's adapted luminance, clamped between the
 * two brightness bounds, and then applies the bias in stops. Both skies that
 * state anything pin the bounds together at 1, which is how a post-process
 * volume spells "no eye adaptation" -- so the answer is exactly `2^bias`.
 *
 * A level that leaves the bounds at Unreal's 0.03 and 8 is asking for a
 * histogram this viewer does not compute. Clamping a scene luminance of one
 * into that range gives one, so such a preset is graded exactly as the two that
 * lock it are, rather than at some invented adaptation.
 */
// 中文：将关卡曝光参数换算为纯倍数（锁定曝光时即 2^bias）。
export function exposureScale(post: EnvironmentPostProcess): number {
  const { minBrightness, maxBrightness, bias } = post.exposure;
  const adapted = Math.min(Math.max(1, minBrightness), Math.max(minBrightness, maxBrightness));
  return Math.pow(2, bias) / (adapted > 0 ? adapted : 1);
}

/* -------------------------------------------------------------------------- *
 * The shader half
 * -------------------------------------------------------------------------- */

const matrix = (values: readonly number[]): string =>
  // GLSL takes a mat3 in column order; the tables above are written in rows,
  // which is the order every published ACES matrix is quoted in.
  `mat3(${[0, 3, 6, 1, 4, 7, 2, 5, 8].map((index) => values[index].toFixed(10)).join(", ")})`;

const vec3 = (values: readonly number[]): string => `vec3(${values.map((value) => value.toFixed(8)).join(", ")})`;

/** One range's terms, pre-multiplied by the global set they nest inside. */
function gradingTerms(terms: EnvironmentGradingTerms, global: EnvironmentGradingTerms): string {
  const scaled = (key: keyof EnvironmentGradingTerms): number[] =>
    [0, 1, 2].map((channel) => terms[key][channel] * terms[key][3] * global[key][channel] * global[key][3]);
  const offset = [0, 1, 2].map((channel) =>
    terms.offset[channel] + terms.offset[3] + global.offset[channel] + global.offset[3]
  );
  return `ColorCorrectTerms(${vec3(scaled("saturation"))}, ${vec3(scaled("contrast"))}, `
    + `${vec3(scaled("gamma"))}, ${vec3(scaled("gain"))}, ${vec3(offset)})`;
}

/**
 * The tone mapping chunk, with every number the level states written into it.
 *
 * They are literals rather than uniforms on purpose, and that is affordable
 * because exactly one material ever compiles this: the output pass. Grading in
 * the scene's own materials was the obvious alternative and is a trap -- three
 * caches programs by a key that knows nothing about a shader chunk having been
 * swapped underneath it, so a preset change would leave every already-compiled
 * material grading through the previous curve.
 */
// 中文：生成内联了关卡参数的 tone mapping GLSL 代码块。
export function toneMappingChunk(post: EnvironmentPostProcess, graded = true): string {
  const grading = post.grading;
  const global = grading.ranges.global;
  const film = post.film;
  const { toeScale, shoulderScale, toeMatch, straightMatch, shoulderMatch } = filmMatchPoints(film);
  // The straight segment is the whole curve when the two match points meet,
  // which no shipped preset asks for but a hand-edited one could.
  const span = shoulderMatch - toeMatch;
  return /* glsl */ `
struct ColorCorrectTerms {
	vec3 saturation;
	vec3 contrast;
	vec3 gamma;
	vec3 gain;
	vec3 offset;
};

vec3 unrealColorCorrect( vec3 working, ColorCorrectTerms terms ) {
	float value = dot( working, ${vec3(AP1_RGB2Y)} );
	working = max( vec3( 0.0 ), mix( vec3( value ), working, terms.saturation ) );
	working = pow( working * ( 1.0 / 0.18 ), terms.contrast ) * 0.18;
	working = pow( working, 1.0 / terms.gamma );
	return working * terms.gain + terms.offset;
}

vec3 unrealGrade( vec3 working ) {
	// 校色 off leaves the curve and takes the correction away, which is the row
	// the game offers: a frame with no curve has nowhere to put anything above
	// white, so that half is not a setting in either.
	${graded ? "" : "return working;"}
	float value = dot( working, ${vec3(AP1_RGB2Y)} );
	float shadowWeight = 1.0 - smoothstep( 0.0, ${grading.shadowsMax.toFixed(6)}, value );
	float highlightWeight = smoothstep( ${grading.highlightsMin.toFixed(6)}, 1.0, value );
	float midWeight = 1.0 - shadowWeight - highlightWeight;
	return unrealColorCorrect( working, ${gradingTerms(grading.ranges.shadows, global)} ) * shadowWeight
		+ unrealColorCorrect( working, ${gradingTerms(grading.ranges.midtones, global)} ) * midWeight
		+ unrealColorCorrect( working, ${gradingTerms(grading.ranges.highlights, global)} ) * highlightWeight;
}

vec3 unrealFilmCurve( vec3 working ) {
	// log10, written as a scaled log2: GLSL ES has no log10 and the constant is
	// exact either way.
	vec3 logColor = log2( max( working, vec3( ${FILM_FLOOR.toExponential()} ) ) ) * ${(Math.LN2 / Math.LN10).toFixed(10)};
	vec3 straight = ${film.slope.toFixed(6)} * ( logColor + ${straightMatch.toFixed(8)} );
	vec3 toe = vec3( ${(-film.blackClip).toFixed(6)} ) + ( ${(2 * toeScale).toFixed(8)} )
		/ ( 1.0 + exp( ${(-2 * film.slope / toeScale).toFixed(8)} * ( logColor - ${toeMatch.toFixed(8)} ) ) );
	vec3 shoulder = vec3( ${(1 + film.whiteClip).toFixed(6)} ) - ( ${(2 * shoulderScale).toFixed(8)} )
		/ ( 1.0 + exp( ${(2 * film.slope / shoulderScale).toFixed(8)} * ( logColor - ${shoulderMatch.toFixed(8)} ) ) );
	vec3 low = mix( straight, toe, step( logColor, vec3( ${toeMatch.toFixed(8)} ) ) );
	vec3 high = mix( straight, shoulder, step( vec3( ${shoulderMatch.toFixed(8)} ), logColor ) );
	vec3 t = clamp( ( logColor - ${toeMatch.toFixed(8)} ) / ${(span || 1e-6).toFixed(8)}, 0.0, 1.0 );
	${span < 0 ? "t = 1.0 - t;" : ""}
	t = ( 3.0 - 2.0 * t ) * t * t;
	return mix( low, high, t );
}

// ACES' red modifier: without it a saturated red turns orange on its way to
// white, which is the one hue shift the curve alone cannot avoid.
vec3 unrealRedModifier( vec3 ap0 ) {
	float mx = max( ap0.r, max( ap0.g, ap0.b ) );
	float mn = min( ap0.r, min( ap0.g, ap0.b ) );
	float saturation = ( max( mx, 1e-10 ) - max( mn, 1e-10 ) ) / max( mx, 1e-2 );
	float hue = ( ap0.r == ap0.g && ap0.g == ap0.b )
		? 0.0
		: degrees( atan( sqrt( 3.0 ) * ( ap0.g - ap0.b ), 2.0 * ap0.r - ap0.g - ap0.b ) );
	if ( hue < 0.0 ) hue += 360.0;
	float centered = hue - ${RRT_RED_HUE.toFixed(1)};
	if ( centered < -180.0 ) centered += 360.0;
	else if ( centered > 180.0 ) centered -= 360.0;
	float weight = smoothstep( 0.0, 1.0, 1.0 - abs( 2.0 * centered / ${RRT_RED_WIDTH.toFixed(1)} ) );
	ap0.r += weight * weight * saturation * ( ${RRT_RED_PIVOT.toFixed(4)} - ap0.r ) * ${(1 - RRT_RED_SCALE).toFixed(4)};
	return ap0;
}

vec3 unrealToneMap( vec3 color ) {
	vec3 working = unrealGrade( ${matrix(SRGB_2_AP1)} * max( color, vec3( 0.0 ) ) );
	vec3 ap0 = unrealRedModifier( ${matrix(AP1_2_AP0)} * working );
	working = max( ${matrix(AP0_2_AP1)} * ap0, vec3( 0.0 ) );
	working = mix( vec3( dot( working, ${vec3(AP1_RGB2Y)} ) ), working, ${PRE_DESATURATE.toFixed(4)} );
	working = unrealFilmCurve( working );
	working = mix( vec3( dot( working, ${vec3(AP1_RGB2Y)} ) ), working, ${POST_DESATURATE.toFixed(4)} );
	return max( ${matrix(AP1_2_SRGB)} * working, vec3( 0.0 ) );
}`;
}
