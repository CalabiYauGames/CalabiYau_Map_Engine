import {
  readActorHeader,
  UGCA_COLOR_OFFSET,
  UGCA_FLAG_HAS_COLOR,
  UGCA_FLAG_MASK,
  UGCA_HEADER_SIZE,
  UGCA_RECORD_STRIDE,
} from "../data/ActorRecordReader";
import type { DecodedChunk } from "./sceneDecoder.types";

interface PendingChunk {
  entries: number[];
}

export const ACTOR_CHUNK_CELL_SIZE = 32;

/** No tint at all, which is what an instance contributes on its own. */
const UNPAINTED: [number, number, number] = [1, 1, 1];

/**
 * Resolve one instance colour: the dye, applied the way the game applies it.
 *
 * Paint does not replace a block's colour, it modulates it. What the game shows
 * is `base * [(1 - M) + M * dye]` per channel, where `base` is the block's own
 * material and M is how much of its surface the dye is allowed to reach. The
 * `base` half of that is the material this instance is already drawn with, so
 * what an instance has to contribute is the bracket -- which is why the dye is
 * bent through the mask here rather than handed to the renderer raw.
 *
 * For the fully dyeable blocks, which is nearly all of them, M is 1 and the
 * bracket collapses to the dye itself. Where it does not, the difference is the
 * whole point: the snow cube at M = 0.48 keeps 52% of its own colour whatever
 * it is dyed, and the raw dye would render it black where the game renders it
 * pale blue.
 *
 * `tools/imageMap/paintFormula` states the same law in display bytes, where it
 * carries a square root over the dye. That root is the transfer curve a frame
 * is encoded through -- this renderer works in linear space and applies it once
 * when the frame is written, exactly as the game does, so the linear term is
 * all that belongs here. The one approximation is the mask: whether the game
 * blends it before or after that curve is not something a screenshot can tell
 * apart, and this takes the simpler reading.
 *
 * A paintable item's colour is the player's choice and must win. Everything
 * else stays white so that its material shows through: a fixed item still
 * carries three leading parameters, and its record colour is a meaningless
 * white regardless.
 *
 * This used to hand unpainted items a stable per-ItemID hue, which was worth it
 * when every actor was an untextured box and hue was the only way to tell two
 * props apart. All but three of the parts now carry a diffuse or a tint of
 * their own, so the hue no longer distinguishes anything -- it just multiplies
 * an arbitrary colour over the material the game actually ships.
 *
 * `paintableItemIds` comes from the cooked item table, which is optional: when
 * it is absent every ItemID is unknown and the record's own colour is trusted
 * only where it is actually non-white.
 */
export function instanceColor(
  view: DataView,
  offset: number,
  itemId: number,
  paintableItemIds: Set<number> | null,
  dyeMasks: ReadonlyMap<number, number> | null = null,
): [number, number, number] {
  const flags = view.getUint8(offset + 7);
  if (flags & ~UGCA_FLAG_MASK) throw new Error("Unsupported UGCA record flags");
  const painted: [number, number, number] = [
    view.getFloat32(offset + UGCA_COLOR_OFFSET, true),
    view.getFloat32(offset + UGCA_COLOR_OFFSET + 4, true),
    view.getFloat32(offset + UGCA_COLOR_OFFSET + 8, true),
  ];
  if (painted.some((value) => !Number.isFinite(value))) throw new Error("UGCA has a non-finite colour");
  if (!(flags & UGCA_FLAG_HAS_COLOR)) return UNPAINTED;
  if (paintableItemIds !== null && !paintableItemIds.has(itemId)) return UNPAINTED;
  const mask = dyeMasks?.get(itemId) ?? 1;
  if (mask >= 1) return painted;
  const kept = 1 - mask;
  return [kept + mask * painted[0], kept + mask * painted[1], kept + mask * painted[2]];
}

export function writeActorMatrix(target: Float32Array, at: number, view: DataView, offset: number): void {
  const x = view.getFloat32(offset + 8, true);
  const y = view.getFloat32(offset + 12, true);
  const z = view.getFloat32(offset + 16, true);
  const qx = view.getFloat32(offset + 20, true);
  const qy = view.getFloat32(offset + 24, true);
  const qz = view.getFloat32(offset + 28, true);
  const qw = view.getFloat32(offset + 32, true);
  const sx = view.getFloat32(offset + 36, true);
  const sy = view.getFloat32(offset + 40, true);
  const sz = view.getFloat32(offset + 44, true);
  const values = [x, y, z, qx, qy, qz, qw, sx, sy, sz];
  if (values.some((value) => !Number.isFinite(value))) throw new Error("UGCA has a non-finite transform");
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
  target.set([
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    x, y, z, 1,
  ], at);
}

function expandBounds(
  matrix: Float32Array,
  offset: number,
  bounds: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number },
): void {
  // The BoxGeometry is translated by (0, 0.5, 0), so its local center and
  // half-extents must be transformed rather than using the Actor origin.
  const centerX = matrix[offset + 12] + matrix[offset + 4] * 0.5;
  const centerY = matrix[offset + 13] + matrix[offset + 5] * 0.5;
  const centerZ = matrix[offset + 14] + matrix[offset + 6] * 0.5;
  const extentX = (Math.abs(matrix[offset]) + Math.abs(matrix[offset + 4]) + Math.abs(matrix[offset + 8])) * 0.5;
  const extentY = (Math.abs(matrix[offset + 1]) + Math.abs(matrix[offset + 5]) + Math.abs(matrix[offset + 9])) * 0.5;
  const extentZ = (Math.abs(matrix[offset + 2]) + Math.abs(matrix[offset + 6]) + Math.abs(matrix[offset + 10])) * 0.5;
  bounds.minX = Math.min(bounds.minX, centerX - extentX);
  bounds.minY = Math.min(bounds.minY, centerY - extentY);
  bounds.minZ = Math.min(bounds.minZ, centerZ - extentZ);
  bounds.maxX = Math.max(bounds.maxX, centerX + extentX);
  bounds.maxY = Math.max(bounds.maxY, centerY + extentY);
  bounds.maxZ = Math.max(bounds.maxZ, centerZ + extentZ);
}

export function decodeActors(
  actorBuffer: ArrayBuffer,
  paintableItemIds: number[] | null = null,
  dyeMasks: readonly (readonly [number, number])[] | null = null,
): DecodedChunk[] {
  const header = readActorHeader(actorBuffer);
  const view = new DataView(actorBuffer);
  const paintable = paintableItemIds === null ? null : new Set(paintableItemIds);
  // Only the blocks that keep part of their own colour are listed, so this is
  // a handful of entries rather than one per item.
  const masks = dyeMasks === null ? null : new Map(dyeMasks.map(([itemId, mask]) => [itemId, mask]));
  const chunks = new Map<string, PendingChunk>();
  for (let index = 0; index < header.count; index += 1) {
    const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
    if (view.getUint8(offset + 7) & ~UGCA_FLAG_MASK) throw new Error("Unsupported UGCA record flags");
    const x = view.getFloat32(offset + 8, true);
    const y = view.getFloat32(offset + 12, true);
    const z = view.getFloat32(offset + 16, true);
    if (![x, y, z].every(Number.isFinite)) throw new Error("UGCA has a non-finite position");
    const key = `${Math.floor(x / ACTOR_CHUNK_CELL_SIZE)}:${Math.floor(y / ACTOR_CHUNK_CELL_SIZE)}:${Math.floor(z / ACTOR_CHUNK_CELL_SIZE)}`;
    const chunk = chunks.get(key) ?? { entries: [] };
    chunk.entries.push(index);
    chunks.set(key, chunk);
  }
  return Array.from(chunks, ([key, chunk]): DecodedChunk => {
    const matrices = new Float32Array(chunk.entries.length * 16);
    const colors = new Float32Array(chunk.entries.length * 3);
    const recordIndexes = new Uint32Array(chunk.entries.length);
    const itemIds = new Uint16Array(chunk.entries.length);
    const bounds = { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
    chunk.entries.forEach((recordIndex, instanceIndex) => {
      const offset = UGCA_HEADER_SIZE + recordIndex * UGCA_RECORD_STRIDE;
      const matrixOffset = instanceIndex * 16;
      writeActorMatrix(matrices, matrixOffset, view, offset);
      const itemId = view.getUint16(offset + 4, true);
      colors.set(instanceColor(view, offset, itemId, paintable, masks), instanceIndex * 3);
      recordIndexes[instanceIndex] = recordIndex;
      itemIds[instanceIndex] = itemId;
      expandBounds(matrices, matrixOffset, bounds);
    });
    return {
      key,
      matrices,
      colors,
      recordIndexes,
      itemIds,
      bounds: [bounds.minX, bounds.minY, bounds.minZ, bounds.maxX, bounds.maxY, bounds.maxZ],
    };
  });
}
