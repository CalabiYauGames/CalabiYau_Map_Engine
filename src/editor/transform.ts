/**
 * Unreal's transform, both ways, for the editor.
 *
 * The protected WASM core applies the forward conversion while compiling scene
 * artifacts. The editor needs both directions: values a user types and the
 * file stores are Unreal degrees and centimetres, while pointer and renderer
 * values use the scene basis. This module owns the app-side conversion and its
 * inverse; Rust tests and real-map artifact tests pin the WASM side separately.
 */

// 中文：Unreal 变换与场景坐标的双向换算，以及旋转合成与角度吸附。
export type Vector3 = [number, number, number];
export type Quaternion = [number, number, number, number];
type Matrix3 = [Vector3, Vector3, Vector3];

const CENTIMETRES_TO_METRES = 0.01;
const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
/** The scene basis: X mirrors, Y and Z trade places. */
const BASIS: Matrix3 = [
  [-1, 0, 0],
  [0, 0, 1],
  [0, -1, 0],
];
/**
 * How close to a whole degree counts as one.
 *
 * A quarter turn that survives quaternion -> matrix -> asin comes back as
 * 89.99999999999999, and an editor that then writes 89.99999999999999 into the
 * file has quietly stopped producing the compact records the game writes for
 * placed blocks. The tolerance is far above the noise and far below any angle
 * a user could mean.
 */
const ANGLE_EPSILON = 1e-6;

/**
 * Unreal's axes in the scene's, without the unit change.
 *
 * The basis is `scene = (-x, z, -y)`, so a direction swaps and negates the same
 * two components a location does. Kept apart from `ueLocationToScene` because a
 * quaternion rotates a *direction*: feeding it metres where centimetres were
 * meant would scale every offset by a hundred.
 */
export function ueVectorToScene(vector: readonly number[]): Vector3 {
  return [-vector[0], vector[2], -vector[1]];
}

/** The scene's axes back in Unreal's, without the unit change. */
export function sceneVectorToUe(vector: readonly number[]): Vector3 {
  return [-vector[0], -vector[2], vector[1]];
}

// 中文：Unreal 厘米坐标转场景米坐标。
export function ueLocationToScene(location: readonly number[]): Vector3 {
  return ueVectorToScene(location).map((axis) => axis * CENTIMETRES_TO_METRES) as Vector3;
}

// 中文：场景米坐标转 Unreal 厘米坐标。
export function sceneToUeLocation(point: readonly number[]): Vector3 {
  return sceneVectorToUe(point).map((axis) => axis / CENTIMETRES_TO_METRES) as Vector3;
}

// 中文：在场景轴与 Unreal 轴之间交换缩放分量。
/** Unreal's XYZ scale in the scene's axes -- self-inverse, so one function. */
export function swapScaleAxes(scale: readonly number[]): Vector3 {
  return [scale[0], scale[2], scale[1]];
}

// 中文：按因子缩放；折叠轴可从零恢复。
/** Scale deltas grow a collapsed axis from the outward distance past neutral. */
export function scaleByFactors(scale: readonly number[], factor: readonly number[], recoverZero = true): Vector3 {
  return [0, 1, 2].map((axis) =>
    recoverZero && scale[axis] === 0
      ? Math.max(0, factor[axis] - 1)
      : scale[axis] * factor[axis]) as Vector3;
}

function transpose(m: Matrix3): Matrix3 {
  return [
    [m[0][0], m[1][0], m[2][0]],
    [m[0][1], m[1][1], m[2][1]],
    [m[0][2], m[1][2], m[2][2]],
  ];
}

function multiply(left: Matrix3, right: Matrix3): Matrix3 {
  const out: Matrix3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      out[row][column] = left[row][0] * right[0][column] + left[row][1] * right[1][column] + left[row][2] * right[2][column];
    }
  }
  return out;
}

/** `FRotator` as a matrix, in Unreal's own left-handed frame. */
function unrealRotationMatrix(rotation: readonly number[]): Matrix3 {
  const [pitch, yaw, roll] = rotation;
  const sp = Math.sin(pitch * DEG2RAD);
  const cp = Math.cos(pitch * DEG2RAD);
  const sy = Math.sin(yaw * DEG2RAD);
  const cy = Math.cos(yaw * DEG2RAD);
  const sr = Math.sin(roll * DEG2RAD);
  const cr = Math.cos(roll * DEG2RAD);
  return [
    [cp * cy, sr * sp * cy - cr * sy, -(cr * sp * cy + sr * sy)],
    [cp * sy, sr * sp * sy + cr * cy, cy * sr - cr * sp * sy],
    [sp, -sr * cp, cr * cp],
  ];
}

// 中文：把世界轴缩放映射到基数旋转后的局部轴。
/** Map world-axis scale factors to the local axes of a cardinal rotation. */
export function worldScaleToLocalAxes(factor: readonly number[], rotation: readonly number[]): Vector3 {
  const unchanged: Vector3 = [factor[0], factor[1], factor[2]];
  if (factor.every((value) => value === factor[0])) return unchanged;
  const matrix = unrealRotationMatrix(rotation);
  const local: Vector3 = [1, 1, 1];
  for (let column = 0; column < 3; column += 1) {
    let worldAxis = 0;
    for (let row = 1; row < 3; row += 1) {
      if (Math.abs(matrix[row][column]) > Math.abs(matrix[worldAxis][column])) worldAxis = row;
    }
    // A freely tilted actor would need shear to match a world-axis stretch.
    // Keep its existing local-axis behavior rather than changing its rotation.
    if (matrix.some((row, axis) => axis !== worldAxis && Math.abs(row[column]) > 1e-6)) return unchanged;
    local[column] = factor[worldAxis];
  }
  return local;
}

/** The same rotation seen from the scene's basis. */
function sceneRotationMatrix(rotation: readonly number[]): Matrix3 {
  return multiply(multiply(BASIS, unrealRotationMatrix(rotation)), transpose(BASIS));
}

function normalizeQuaternion(q: Quaternion): Quaternion {
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  if (!Number.isFinite(length) || length <= 0) throw new Error("rotation quaternion cannot be normalized");
  const n: Quaternion = [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
  // A quaternion and its negation are the same rotation; fixing the sign keeps
  // two equal rotations comparable field by field.
  return n[3] < 0 ? [-n[0], -n[1], -n[2], -n[3]] : n;
}

function quaternionFromMatrix(m: Matrix3): Quaternion {
  const [m00, m01, m02] = m[0];
  const [m10, m11, m12] = m[1];
  const [m20, m21, m22] = m[2];
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const scale = Math.sqrt(trace + 1) * 2;
    return normalizeQuaternion([(m21 - m12) / scale, (m02 - m20) / scale, (m10 - m01) / scale, 0.25 * scale]);
  }
  if (m00 > m11 && m00 > m22) {
    const scale = Math.sqrt(1 + m00 - m11 - m22) * 2;
    return normalizeQuaternion([0.25 * scale, (m01 + m10) / scale, (m02 + m20) / scale, (m21 - m12) / scale]);
  }
  if (m11 > m22) {
    const scale = Math.sqrt(1 + m11 - m00 - m22) * 2;
    return normalizeQuaternion([(m01 + m10) / scale, 0.25 * scale, (m12 + m21) / scale, (m02 - m20) / scale]);
  }
  const scale = Math.sqrt(1 + m22 - m00 - m11) * 2;
  return normalizeQuaternion([(m02 + m20) / scale, (m12 + m21) / scale, 0.25 * scale, (m10 - m01) / scale]);
}

function matrixFromQuaternion(q: Quaternion): Matrix3 {
  const [x, y, z, w] = normalizeQuaternion([...q] as Quaternion);
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  return [
    [1 - 2 * (yy + zz), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (xx + zz), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (xx + yy)],
  ];
}

// 中文：FRotator 转场景四元数。
export function ueRotationToQuaternion(rotation: readonly number[]): Quaternion {
  return quaternionFromMatrix(sceneRotationMatrix(rotation));
}

/* -------------------------------------------------------------------------- *
 * Composing rotations, which is what a gizmo does.
 * -------------------------------------------------------------------------- */

/**
 * `a` applied after `b`, in the scene's basis.
 *
 * The transformer needs this because a drag says "turn by this much *more*",
 * and an `FRotator` is not a thing you can add to: pitch, yaw and roll are
 * applied in a fixed order, so summing two of them component by component gives
 * the right answer only when they share an axis. Going through quaternions and
 * back is exact for every case, and `quaternionToUeRotation` already knows how
 * to pick a rotator out of the result.
 */
// 中文：在场景基下组合两个旋转。
export function multiplyQuaternions(a: Quaternion, b: Quaternion): Quaternion {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return normalizeQuaternion([
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ]);
}

// 中文：绕场景轴生成四元数。
/** A turn about a scene-space axis, which is how a ring handle reports itself. */
export function quaternionFromAxisAngle(axis: readonly number[], radians: number): Quaternion {
  const length = Math.hypot(axis[0], axis[1], axis[2]);
  if (!Number.isFinite(length) || length <= 0) return [0, 0, 0, 1];
  const half = radians / 2;
  const scale = Math.sin(half) / length;
  return normalizeQuaternion([axis[0] * scale, axis[1] * scale, axis[2] * scale, Math.cos(half)]);
}

// 中文：用四元数旋转向量。
/** Turn a scene-space vector by a scene-space rotation. */
export function rotateVector(q: Quaternion, v: readonly number[]): Vector3 {
  const m = matrixFromQuaternion([...q] as Quaternion);
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

/**
 * How close to a whole centimetre counts as one.
 *
 * The same idea as `ANGLE_EPSILON`, and load-bearing for the same reason. A
 * block orbited a quarter turn about a pivot lands on 149.99999999999997 rather
 * than 150, and `isCellAligned` asks for exactness -- so without this a gizmo
 * turn that ends exactly where a compact record could hold it would silently
 * leave every block it touched as a 67-byte mode 2 record instead of a 38-byte
 * mode 1 one. Every location a cell decodes to is a whole number of
 * centimetres, so snapping to one is precisely the test that matters.
 */
const LOCATION_EPSILON = 1e-6;

// 中文：把接近整厘米的位置吸附为整数。
export function snapLocation(location: readonly number[]): Vector3 {
  return [0, 1, 2].map((axis) => {
    const value = location[axis];
    if (!Number.isFinite(value)) return 0;
    const rounded = Math.round(value);
    return Math.abs(value - rounded) < LOCATION_EPSILON ? rounded : value;
  }) as Vector3;
}

// 中文：折角到 [0, 360)，并清理整度附近的浮点噪声。
/** Fold an angle into [0, 360), then clean up float noise around whole degrees. */
export function normalizeAngle(degrees: number): number {
  if (!Number.isFinite(degrees)) return 0;
  const folded = ((degrees % 360) + 360) % 360;
  const rounded = Math.round(folded);
  const snapped = Math.abs(folded - rounded) < ANGLE_EPSILON ? rounded : folded;
  return snapped === 360 ? 0 : snapped;
}

// 中文：从场景四元数反解 FRotator。
/**
 * Recover the `FRotator` behind a scene-space rotation.
 *
 * `Rue = Bᵀ · M · B` undoes the basis change, and the rotator falls out of that
 * matrix the way Unreal builds it: the third row is `(sin p, -sin r cos p,
 * cos r cos p)`, so pitch is an arcsine and the other two are arctangents.
 * Straight up or down is the degenerate case -- pitch at ±90 leaves yaw and
 * roll turning about the same axis -- and there the whole turn is given to yaw,
 * which is the convention the compact rotations already use.
 */
export function quaternionToUeRotation(quaternion: Quaternion): Vector3 {
  const m = multiply(multiply(transpose(BASIS), matrixFromQuaternion(quaternion)), BASIS);
  const sinPitch = Math.min(1, Math.max(-1, m[2][0]));
  const pitch = Math.asin(sinPitch);
  const cosPitch = Math.cos(pitch);
  const [yaw, roll] = Math.abs(cosPitch) > 1e-6
    ? [Math.atan2(m[1][0], m[0][0]), Math.atan2(-m[2][1], m[2][2])]
    : [Math.atan2(-m[0][1], m[1][1]), 0];
  return [signedAngle(pitch * RAD2DEG), normalizeAngle(yaw * RAD2DEG), signedAngle(roll * RAD2DEG)];
}

// 中文：折角到 (-180, 180]。
/** The same fold, but into (-180, 180] -- how pitch and roll read to a user. */
export function signedAngle(degrees: number): number {
  const folded = normalizeAngle(degrees);
  return folded > 180 ? folded - 360 : folded;
}

// 中文：仅偏航的整四分之一圈映射为紧凑索引。
/** The compact rotation index a yaw-only quarter turn maps to, or null. */
export function compactRotationIndex(rotation: readonly number[]): number | null {
  const [pitch, yaw, roll] = [signedAngle(rotation[0]), normalizeAngle(rotation[1]), signedAngle(rotation[2])];
  if (pitch !== 0 || roll !== 0) return null;
  return yaw % 90 === 0 ? (yaw / 90) % 4 : null;
}

export const COMPACT_ROTATIONS: readonly Vector3[] = [
  [0, 0, 0],
  [0, 90, 0],
  [0, 180, 0],
  [0, 270, 0],
];
