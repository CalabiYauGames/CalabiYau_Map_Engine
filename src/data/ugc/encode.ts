/**
 * In-browser equivalents of the Python scene exporters.
 *
 * These produce the exact `UGCA/2` actor artifact and `UGCN/1` navmesh
 * artifact the FastAPI backend used to bake, so the existing decode/render
 * pipeline (`ActorRecordReader`, `decodeActors`, `SceneController`) consumes
 * browser-compiled scenes unchanged.
 */

import { actorPositionToThree, actorRotationToThree, actorScaleToThree, detourPositionToThree } from "./coords";
import type { Quaternion, Vector3 } from "./coords";
import type { ActorRecord, NavTile, UgcMap } from "./types";

const UGCA_HEADER_SIZE = 16;
const UGCA_RECORD_STRIDE = 60;
const UGCA_VERSION = 2;
const UGCA_FLAG_HAS_COLOR = 0x01;
const UGCN_HEADER_SIZE = 16;
const UGCN_RECORD_STRIDE = 44;
const UGCN_VERSION = 1;
const WHITE: Vector3 = [1, 1, 1];
const MAX_VP = 6;

export interface Placement {
  actorId: number;
  itemId: number;
  transformMode: number;
  position: Vector3;
  quaternion: Quaternion;
  scale: Vector3;
  color: Vector3;
  hasColor: boolean;
}

/** Paint colour carried by an actor's leading parameters (white when absent). */
function paintColor(params: number[]): { color: Vector3; hasColor: boolean } {
  if (params.length < 3) return { color: WHITE, hasColor: false };
  const color: Vector3 = [params[0], params[1], params[2]];
  for (const value of color) {
    if (!Number.isFinite(value) || value < 0 || value > 1) return { color: WHITE, hasColor: false };
  }
  return { color, hasColor: true };
}

export function buildPlacement(actor: ActorRecord): Placement {
  const { color, hasColor } = paintColor(actor.params);
  return {
    actorId: actor.actorId,
    itemId: actor.itemId,
    transformMode: actor.transform.mode,
    position: actorPositionToThree(actor.transform.location),
    quaternion: actorRotationToThree(actor.transform.rotation),
    scale: actorScaleToThree(actor.transform.scale),
    color,
    hasColor,
  };
}

export function encodeActorBinary(placements: Placement[]): Uint8Array {
  const count = placements.length;
  const out = new Uint8Array(UGCA_HEADER_SIZE + count * UGCA_RECORD_STRIDE);
  const view = new DataView(out.buffer);
  view.setUint8(0, 0x55); // 'U'
  view.setUint8(1, 0x47); // 'G'
  view.setUint8(2, 0x43); // 'C'
  view.setUint8(3, 0x41); // 'A'
  view.setUint16(4, UGCA_VERSION, true);
  view.setUint16(6, UGCA_HEADER_SIZE, true);
  view.setUint32(8, count, true);
  view.setUint32(12, UGCA_RECORD_STRIDE, true);
  let offset = UGCA_HEADER_SIZE;
  for (const p of placements) {
    view.setInt32(offset, p.actorId, true);
    view.setUint16(offset + 4, p.itemId, true);
    view.setUint8(offset + 6, p.transformMode);
    view.setUint8(offset + 7, p.hasColor ? UGCA_FLAG_HAS_COLOR : 0);
    view.setFloat32(offset + 8, p.position[0], true);
    view.setFloat32(offset + 12, p.position[1], true);
    view.setFloat32(offset + 16, p.position[2], true);
    view.setFloat32(offset + 20, p.quaternion[0], true);
    view.setFloat32(offset + 24, p.quaternion[1], true);
    view.setFloat32(offset + 28, p.quaternion[2], true);
    view.setFloat32(offset + 32, p.quaternion[3], true);
    view.setFloat32(offset + 36, p.scale[0], true);
    view.setFloat32(offset + 40, p.scale[1], true);
    view.setFloat32(offset + 44, p.scale[2], true);
    view.setFloat32(offset + 48, p.color[0], true);
    view.setFloat32(offset + 52, p.color[1], true);
    view.setFloat32(offset + 56, p.color[2], true);
    offset += UGCA_RECORD_STRIDE;
  }
  return out;
}

function detailVertex(tile: NavTile, polygonIndex: number, cornerIndex: number): Vector3 {
  const polyVc = tile.polygonVertexCounts[polygonIndex];
  if (cornerIndex < polyVc) {
    const vi = tile.polygonVertexIndices[polygonIndex * MAX_VP + cornerIndex];
    return detourPositionToThree([tile.vertices[vi * 3], tile.vertices[vi * 3 + 1], tile.vertices[vi * 3 + 2]]);
  }
  const base = tile.detailVertexBase[polygonIndex] + cornerIndex - polyVc;
  return detourPositionToThree([tile.detailVertices[base * 3], tile.detailVertices[base * 3 + 1], tile.detailVertices[base * 3 + 2]]);
}

interface ExpandedNav {
  triangleCount: number;
  bytes: Uint8Array;
  bounds: Bounds | null;
}

/** Expand ground-polygon detail triangles into a UGCN/1 artifact. */
export function encodeNavmeshBinary(map: UgcMap): ExpandedNav {
  const tiles = map.navmesh?.tiles ?? [];
  // First pass: count triangles so the artifact is allocated once.
  let total = 0;
  for (const tile of tiles) {
    const ground = tile.offMeshBase;
    if (ground > tile.detailTriangleBase.length) throw new Error("Detour ground polygon/detail mesh counts disagree");
    for (let p = 0; p < ground; p += 1) total += tile.detailTriangleCount[p];
  }
  const out = new Uint8Array(UGCN_HEADER_SIZE + total * UGCN_RECORD_STRIDE);
  const view = new DataView(out.buffer);
  view.setUint8(0, 0x55); // 'U'
  view.setUint8(1, 0x47); // 'G'
  view.setUint8(2, 0x43); // 'C'
  view.setUint8(3, 0x4e); // 'N'
  view.setUint16(4, UGCN_VERSION, true);
  view.setUint16(6, UGCN_HEADER_SIZE, true);
  view.setUint32(8, total, true);
  view.setUint32(12, UGCN_RECORD_STRIDE, true);

  let offset = UGCN_HEADER_SIZE;
  let min: Vector3 | null = null;
  let max: Vector3 | null = null;
  const extend = (v: Vector3): void => {
    if (min === null || max === null) {
      min = [v[0], v[1], v[2]];
      max = [v[0], v[1], v[2]];
      return;
    }
    for (let a = 0; a < 3; a += 1) {
      if (v[a] < min[a]) min[a] = v[a];
      if (v[a] > max[a]) max[a] = v[a];
    }
  };

  tiles.forEach((tile, tileIndex) => {
    const ground = tile.offMeshBase;
    const triCount = tile.detailTriangles.length / 4;
    for (let p = 0; p < ground; p += 1) {
      const start = tile.detailTriangleBase[p];
      const end = start + tile.detailTriangleCount[p];
      if (start < 0 || end > triCount) throw new Error("Detour detail triangle range is invalid");
      for (let t = start; t < end; t += 1) {
        const a = detailVertex(tile, p, tile.detailTriangles[t * 4]);
        const b = detailVertex(tile, p, tile.detailTriangles[t * 4 + 1]);
        const c = detailVertex(tile, p, tile.detailTriangles[t * 4 + 2]);
        const values = [a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]];
        for (let k = 0; k < 9; k += 1) view.setFloat32(offset + k * 4, values[k], true);
        view.setUint32(offset + 36, tileIndex, true);
        view.setUint32(offset + 40, p, true);
        offset += UGCN_RECORD_STRIDE;
        extend(a);
        extend(b);
        extend(c);
      }
    }
  });

  return { triangleCount: total, bytes: out, bounds: min && max ? { min, max } : null };
}

export interface Bounds {
  min: Vector3;
  max: Vector3;
}

function quaternionMatrix(q: Quaternion): [Vector3, Vector3, Vector3] {
  const [x, y, z, w] = q;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;
  return [
    [1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy)],
    [2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx)],
    [2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy)],
  ];
}

/** Transformed AABB of BoxGeometry(1,1,1).translate(0,.5,0) -- the placeholder. */
export function placeholderBounds(p: Placement): Bounds {
  const rotation = quaternionMatrix(p.quaternion);
  const scaledCenter: Vector3 = [0, 0.5 * p.scale[1], 0];
  const center: Vector3 = [0, 0, 0];
  for (let row = 0; row < 3; row += 1) {
    center[row] = p.position[row] + rotation[row][0] * scaledCenter[0] + rotation[row][1] * scaledCenter[1] + rotation[row][2] * scaledCenter[2];
  }
  const half: Vector3 = [0.5 * Math.abs(p.scale[0]), 0.5 * Math.abs(p.scale[1]), 0.5 * Math.abs(p.scale[2])];
  const extents: Vector3 = [0, 0, 0];
  for (let row = 0; row < 3; row += 1) {
    extents[row] = Math.abs(rotation[row][0]) * half[0] + Math.abs(rotation[row][1]) * half[1] + Math.abs(rotation[row][2]) * half[2];
  }
  return {
    min: [center[0] - extents[0], center[1] - extents[1], center[2] - extents[2]],
    max: [center[0] + extents[0], center[1] + extents[1], center[2] + extents[2]],
  };
}

export function unionBounds(a: Bounds, b: Bounds): Bounds {
  return {
    min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
    max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
  };
}

export function originBounds(placements: Placement[]): Bounds | null {
  if (placements.length === 0) return null;
  const min: Vector3 = [...placements[0].position];
  const max: Vector3 = [...placements[0].position];
  for (const p of placements) {
    for (let a = 0; a < 3; a += 1) {
      if (p.position[a] < min[a]) min[a] = p.position[a];
      if (p.position[a] > max[a]) max[a] = p.position[a];
    }
  }
  return { min, max };
}

export const STRIDES = { UGCA_RECORD_STRIDE, UGCN_RECORD_STRIDE };
