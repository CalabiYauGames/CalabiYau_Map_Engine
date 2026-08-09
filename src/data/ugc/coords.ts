/**
 * The single UE/Detour -> Three.js coordinate conversion, ported verbatim from
 * `tools/map_baker/coordinate_system.py`.
 *
 * Expression structure and evaluation order are preserved so the float64 math
 * -- and therefore the float32 values packed into the scene artifacts -- match
 * the canonical Python exporter as closely as the platform `Math.sin/cos`
 * implementations allow.
 */

export type Vector3 = [number, number, number];
export type Quaternion = [number, number, number, number];
export type Matrix3 = [Vector3, Vector3, Vector3];

const CENTIMETERS_TO_METERS = 0.01;
// Precompute degrees->radians exactly as CPython's math.radians does: a single
// constant `pi/180` multiplied by the angle, NOT `deg * PI / 180`.
const DEG2RAD = Math.PI / 180;
const BASIS: Matrix3 = [
  [-1, 0, 0],
  [0, 0, 1],
  [0, -1, 0],
];

export class CoordinateSystemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoordinateSystemError";
  }
}

function assertFinite3(values: Vector3, label: string): void {
  if (!Number.isFinite(values[0]) || !Number.isFinite(values[1]) || !Number.isFinite(values[2])) {
    throw new CoordinateSystemError(`${label} must contain three finite values`);
  }
}

export function actorPositionToThree(location: Vector3): Vector3 {
  assertFinite3(location, "actor location");
  const [x, y, z] = location;
  return [-x * CENTIMETERS_TO_METERS, z * CENTIMETERS_TO_METERS, -y * CENTIMETERS_TO_METERS];
}

export function detourPositionToThree(location: Vector3): Vector3 {
  const [x, y, z] = location;
  return [x * CENTIMETERS_TO_METERS, y * CENTIMETERS_TO_METERS, z * CENTIMETERS_TO_METERS];
}

export function actorScaleToThree(scale: Vector3): Vector3 {
  assertFinite3(scale, "actor scale");
  const [x, y, z] = scale;
  return [x, z, y];
}

function transpose(m: Matrix3): Matrix3 {
  return [
    [m[0][0], m[1][0], m[2][0]],
    [m[0][1], m[1][1], m[2][1]],
    [m[0][2], m[1][2], m[2][2]],
  ];
}

function multiply(left: Matrix3, right: Matrix3): Matrix3 {
  const out: Matrix3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let row = 0; row < 3; row += 1) {
    for (let column = 0; column < 3; column += 1) {
      // Left-to-right sum over k, matching Python's `sum(... for k in range(3))`.
      out[row][column] = left[row][0] * right[0][column] + left[row][1] * right[1][column] + left[row][2] * right[2][column];
    }
  }
  return out;
}

function unrealRotationMatrix(rotation: Vector3): Matrix3 {
  assertFinite3(rotation, "actor rotation");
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

function threeRotationMatrix(rotation: Vector3): Matrix3 {
  return multiply(multiply(BASIS, unrealRotationMatrix(rotation)), transpose(BASIS));
}

function normalizeQuaternion(q: Quaternion): Quaternion {
  const length = Math.sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]);
  if (!Number.isFinite(length) || length <= 0) throw new CoordinateSystemError("rotation quaternion cannot be normalized");
  let n: Quaternion = [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
  if (n[3] < 0) n = [-n[0], -n[1], -n[2], -n[3]];
  if (!n.every((value) => Number.isFinite(value))) throw new CoordinateSystemError("rotation quaternion is not finite");
  return n;
}

function quaternionFromMatrix(m: Matrix3): Quaternion {
  const [m00, m01, m02] = m[0];
  const [m10, m11, m12] = m[1];
  const [m20, m21, m22] = m[2];
  const trace = m00 + m11 + m22;
  let q: Quaternion;
  if (trace > 0) {
    const scale = Math.sqrt(trace + 1) * 2;
    q = [(m21 - m12) / scale, (m02 - m20) / scale, (m10 - m01) / scale, 0.25 * scale];
  } else if (m00 > m11 && m00 > m22) {
    const scale = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [0.25 * scale, (m01 + m10) / scale, (m02 + m20) / scale, (m21 - m12) / scale];
  } else if (m11 > m22) {
    const scale = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / scale, 0.25 * scale, (m12 + m21) / scale, (m02 - m20) / scale];
  } else {
    const scale = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / scale, (m12 + m21) / scale, 0.25 * scale, (m10 - m01) / scale];
  }
  return normalizeQuaternion(q);
}

export function actorRotationToThree(rotation: Vector3): Quaternion {
  return quaternionFromMatrix(threeRotationMatrix(rotation));
}
