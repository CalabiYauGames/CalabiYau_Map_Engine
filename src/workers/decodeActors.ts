import {
  readActorHeader,
  UGCA_COLOR_OFFSET,
  UGCA_FLAG_HAS_COLOR,
  UGCA_FLAG_MASK,
  UGCA_HEADER_SIZE,
  UGCA_RECORD_STRIDE,
} from "../data/ActorRecordReader";
import type { DecodedChunk, VoxelSourceBatch } from "./sceneDecoder.types";

// 中文：把 UGCA 记录转换成渲染用矩阵/颜色分块，并分流可紧凑化的体素。

export interface DecodedActorScene {
  chunks: DecodedChunk[];
  voxelBatches: VoxelSourceBatch[];
}

export const ACTOR_CHUNK_CELL_SIZE = 32;
export const VOXEL_SOURCE_CHUNK_SIZE = 16;
const VOXEL_TRANSFORM_TOLERANCE = 1e-4;
export const VOXEL_IDENTITY_QUATERNION_TOLERANCE = 1e-4;

const ROUTE_SPATIAL_ORDINARY = 1;
const ROUTE_COMPACT_CANDIDATE = 2;
const ROUTE_VOXEL = 3;
const MOSA_SETTINGS_ITEM_ID = 999;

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
// 中文：染料按 mask 调制基色；非可涂色道具保持白色。
export function instanceColor(
  view: DataView,
  offset: number,
  itemId: number,
  paintableItemIds: Set<number> | null,
  dyeMasks: ReadonlyMap<number, number> | null = null,
): [number, number, number] {
  const flags = view.getUint8(offset + 7);
  if (flags & ~UGCA_FLAG_MASK) throw new Error("Unsupported UGCA record flags");
  const red = view.getFloat32(offset + UGCA_COLOR_OFFSET, true);
  const green = view.getFloat32(offset + UGCA_COLOR_OFFSET + 4, true);
  const blue = view.getFloat32(offset + UGCA_COLOR_OFFSET + 8, true);
  if (!Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue)) {
    throw new Error("UGCA has a non-finite colour");
  }
  if (!(flags & UGCA_FLAG_HAS_COLOR)) return UNPAINTED;
  if (paintableItemIds !== null && !paintableItemIds.has(itemId)) return UNPAINTED;
  const mask = dyeMasks?.get(itemId) ?? 1;
  if (mask >= 1) return [red, green, blue];
  const kept = 1 - mask;
  return [kept + mask * red, kept + mask * green, kept + mask * blue];
}

// 中文：四元数与缩放的列主序 4×4 矩阵，可直接交给 three。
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
  if (
    !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)
    || !Number.isFinite(qx) || !Number.isFinite(qy) || !Number.isFinite(qz) || !Number.isFinite(qw)
    || !Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz)
  ) {
    throw new Error("UGCA has a non-finite transform");
  }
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
  target[at] = (1 - (yy + zz)) * sx;
  target[at + 1] = (xy + wz) * sx;
  target[at + 2] = (xz - wy) * sx;
  target[at + 3] = 0;
  target[at + 4] = (xy - wz) * sy;
  target[at + 5] = (1 - (xx + zz)) * sy;
  target[at + 6] = (yz + wx) * sy;
  target[at + 7] = 0;
  target[at + 8] = (xz + wy) * sz;
  target[at + 9] = (yz - wx) * sz;
  target[at + 10] = (1 - (xx + yy)) * sz;
  target[at + 11] = 0;
  target[at + 12] = x;
  target[at + 13] = y;
  target[at + 14] = z;
  target[at + 15] = 1;
}

function expandBounds(
  matrix: Float32Array,
  offset: number,
  bounds: [number, number, number, number, number, number],
): void {
  // The BoxGeometry is translated by (0, 0.5, 0), so its local center and
  // half-extents must be transformed rather than using the Actor origin.
  const centerX = matrix[offset + 12] + matrix[offset + 4] * 0.5;
  const centerY = matrix[offset + 13] + matrix[offset + 5] * 0.5;
  const centerZ = matrix[offset + 14] + matrix[offset + 6] * 0.5;
  const extentX = (Math.abs(matrix[offset]) + Math.abs(matrix[offset + 4]) + Math.abs(matrix[offset + 8])) * 0.5;
  const extentY = (Math.abs(matrix[offset + 1]) + Math.abs(matrix[offset + 5]) + Math.abs(matrix[offset + 9])) * 0.5;
  const extentZ = (Math.abs(matrix[offset + 2]) + Math.abs(matrix[offset + 6]) + Math.abs(matrix[offset + 10])) * 0.5;
  bounds[0] = Math.min(bounds[0], centerX - extentX);
  bounds[1] = Math.min(bounds[1], centerY - extentY);
  bounds[2] = Math.min(bounds[2], centerZ - extentZ);
  bounds[3] = Math.max(bounds[3], centerX + extentX);
  bounds[4] = Math.max(bounds[4], centerY + extentY);
  bounds[5] = Math.max(bounds[5], centerZ + extentZ);
}

// 中文：场景轴与体素轴的换算：X/Z 翻转并偏半格，Y 与 Z 互换。
function voxelCellX(sceneX: number): number { return Math.round(-sceneX - 0.5); }
function voxelCellY(sceneZ: number): number { return Math.round(-sceneZ - 0.5); }
function voxelCellZ(sceneY: number): number { return Math.round(sceneY); }

function isVoxelCellPosition(
  sceneX: number,
  sceneY: number,
  sceneZ: number,
  cellX: number,
  cellY: number,
  cellZ: number,
): boolean {
  return Math.abs(sceneX + cellX + 0.5) <= VOXEL_TRANSFORM_TOLERANCE
    && Math.abs(sceneZ + cellY + 0.5) <= VOXEL_TRANSFORM_TOLERANCE
    && Math.abs(sceneY - cellZ) <= VOXEL_TRANSFORM_TOLERANCE;
}

function writeInstanceColor(
  target: Float32Array,
  at: number,
  view: DataView,
  offset: number,
  itemId: number,
  paintable: Set<number> | null,
  masks: ReadonlyMap<number, number> | null,
): void {
  const flags = view.getUint8(offset + 7);
  if (flags & ~UGCA_FLAG_MASK) throw new Error("Unsupported UGCA record flags");
  const red = view.getFloat32(offset + UGCA_COLOR_OFFSET, true);
  const green = view.getFloat32(offset + UGCA_COLOR_OFFSET + 4, true);
  const blue = view.getFloat32(offset + UGCA_COLOR_OFFSET + 8, true);
  if (!Number.isFinite(red) || !Number.isFinite(green) || !Number.isFinite(blue)) {
    throw new Error("UGCA has a non-finite colour");
  }
  if (!(flags & UGCA_FLAG_HAS_COLOR) || (paintable !== null && !paintable.has(itemId))) {
    target[at] = 1;
    target[at + 1] = 1;
    target[at + 2] = 1;
    return;
  }
  const mask = masks?.get(itemId) ?? 1;
  if (mask >= 1) {
    target[at] = red;
    target[at + 1] = green;
    target[at + 2] = blue;
    return;
  }
  const kept = 1 - mask;
  target[at] = kept + mask * red;
  target[at + 1] = kept + mask * green;
  target[at + 2] = kept + mask * blue;
}

/** Packed RGB bytes, or -1 when the resolved colour cannot use the compact path. */
// 中文：颜色超出 [0,1] 时返回 -1，表示不能走字节打包路径。
function compactVoxelColor(
  view: DataView,
  offset: number,
  itemId: number,
  paintable: Set<number> | null,
  masks: ReadonlyMap<number, number> | null,
): number {
  const flags = view.getUint8(offset + 7);
  if (flags & ~UGCA_FLAG_MASK) throw new Error("Unsupported UGCA record flags");
  const sourceRed = view.getFloat32(offset + UGCA_COLOR_OFFSET, true);
  const sourceGreen = view.getFloat32(offset + UGCA_COLOR_OFFSET + 4, true);
  const sourceBlue = view.getFloat32(offset + UGCA_COLOR_OFFSET + 8, true);
  if (!Number.isFinite(sourceRed) || !Number.isFinite(sourceGreen) || !Number.isFinite(sourceBlue)) {
    throw new Error("UGCA has a non-finite colour");
  }
  let red = 1;
  let green = 1;
  let blue = 1;
  if ((flags & UGCA_FLAG_HAS_COLOR) && (paintable === null || paintable.has(itemId))) {
    const mask = masks?.get(itemId) ?? 1;
    if (mask >= 1) {
      red = sourceRed;
      green = sourceGreen;
      blue = sourceBlue;
    } else {
      const kept = 1 - mask;
      red = kept + mask * sourceRed;
      green = kept + mask * sourceGreen;
      blue = kept + mask * sourceBlue;
    }
  }
  if (red < 0 || red > 1 || green < 0 || green > 1 || blue < 0 || blue > 1) return -1;
  return ((Math.round(red * 255) & 0xff) << 16)
    | ((Math.round(green * 255) & 0xff) << 8)
    | (Math.round(blue * 255) & 0xff);
}

function isVoxelIdentityComponents(x: number, y: number, z: number, w: number, tolerance: number): boolean {
  const scalarError = Math.abs(w) - 1;
  return x * x + y * y + z * z + scalarError * scalarError <= tolerance * tolerance;
}

/** Quaternion distance to either sign of identity, since q and -q rotate alike. */
// 中文：q 与 -q 等价，故按到两种单位四元数的距离判定。
export function isVoxelIdentityQuaternion(
  quaternion: readonly [number, number, number, number],
  tolerance = VOXEL_IDENTITY_QUATERNION_TOLERANCE,
): boolean {
  if (!Number.isFinite(tolerance) || tolerance <= 0) return false;
  const [x, y, z, w] = quaternion;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(w)) return false;
  return isVoxelIdentityComponents(x, y, z, w, tolerance);
}

const TRIPLE_ACTOR_CHUNK = 0;
const TRIPLE_VOXEL_CELL = 1;
const TRIPLE_VOXEL_CHUNK = 2;
type TripleKind = typeof TRIPLE_ACTOR_CHUNK | typeof TRIPLE_VOXEL_CELL | typeof TRIPLE_VOXEL_CHUNK;

function hashTableCapacity(entries: number): number {
  let capacity = 16;
  while (entries > Math.floor(capacity * 0.7)) capacity *= 2;
  return capacity;
}

/**
 * Interns numeric triples without retaining a coordinate copy.
 *
 * A slot points at the first UGCA record for its triple. Hash collisions are
 * resolved by recomputing that record's coordinates from the source buffer.
 * This keeps the large planner to three typed arrays: slots, first records and
 * exact destination counts. No record-sized strings, tuples or Map nodes are
 * needed, and IEEE-754 keys retain the old string-key behaviour even outside
 * the signed 32-bit range.
 */
// 中文：用三个 typed array 对三元组去重/计数，不保留坐标副本。
class RecordTripleIndex {
  private slots: Uint32Array;
  private firstRecords: Uint32Array;
  private counts: Uint32Array;
  private sizeValue = 0;
  private kind: TripleKind;
  private readonly hashFloat: Float64Array;
  private readonly hashWords: Uint32Array;

  constructor(
    private readonly view: DataView,
    kind: TripleKind,
    expectedEntries = 0,
  ) {
    const entryCapacity = Math.max(16, expectedEntries);
    this.kind = kind;
    this.slots = new Uint32Array(hashTableCapacity(expectedEntries));
    this.firstRecords = new Uint32Array(entryCapacity);
    this.counts = new Uint32Array(entryCapacity);
    this.hashFloat = new Float64Array(1);
    this.hashWords = new Uint32Array(this.hashFloat.buffer);
  }

  get size(): number { return this.sizeValue; }

  reset(kind: TripleKind): void {
    this.slots.fill(0);
    this.counts.fill(0, 0, this.sizeValue);
    this.sizeValue = 0;
    this.kind = kind;
  }

  internOnly(recordIndex: number, x: number, y: number, z: number): number {
    return this.intern(recordIndex, x, y, z);
  }

  increment(recordIndex: number, x: number, y: number, z: number): number {
    const entry = this.intern(recordIndex, x, y, z);
    this.counts[entry] += 1;
    return entry;
  }

  incrementExisting(x: number, y: number, z: number): number {
    const entry = this.lookup(x, y, z);
    if (entry < 0) throw new Error("Actor chunk planner lost a source record");
    this.counts[entry] += 1;
    return entry;
  }

  countAt(entry: number): number { return this.counts[entry]; }

  countFor(x: number, y: number, z: number): number {
    const entry = this.lookup(x, y, z);
    return entry < 0 ? 0 : this.counts[entry];
  }

  keyAt(entry: number): string {
    const recordIndex = this.firstRecords[entry];
    return `${this.coordinate(recordIndex, 0)}:${this.coordinate(recordIndex, 1)}:${this.coordinate(recordIndex, 2)}`;
  }

  originAt(entry: number): [number, number, number] {
    const recordIndex = this.firstRecords[entry];
    return [
      this.coordinate(recordIndex, 0) * VOXEL_SOURCE_CHUNK_SIZE,
      this.coordinate(recordIndex, 1) * VOXEL_SOURCE_CHUNK_SIZE,
      this.coordinate(recordIndex, 2) * VOXEL_SOURCE_CHUNK_SIZE,
    ];
  }

  lookup(x: number, y: number, z: number): number {
    const slot = this.findSlot(x, y, z);
    const stored = this.slots[slot];
    return stored === 0 ? -1 : stored - 1;
  }

  private intern(recordIndex: number, x: number, y: number, z: number): number {
    let slot = this.findSlot(x, y, z);
    const stored = this.slots[slot];
    if (stored !== 0) return stored - 1;
    if ((this.sizeValue + 1) * 10 > this.slots.length * 7) {
      this.resizeSlots(this.slots.length * 2);
      slot = this.findSlot(x, y, z);
    }
    this.ensureEntryCapacity(this.sizeValue + 1);
    const entry = this.sizeValue;
    this.sizeValue += 1;
    this.firstRecords[entry] = recordIndex;
    this.counts[entry] = 0;
    this.slots[slot] = entry + 1;
    return entry;
  }

  private findSlot(x: number, y: number, z: number): number {
    const mask = this.slots.length - 1;
    let slot = this.hash(x, y, z) & mask;
    while (true) {
      const stored = this.slots[slot];
      if (stored === 0 || this.same(stored - 1, x, y, z)) return slot;
      slot = (slot + 1) & mask;
    }
  }

  private same(entry: number, x: number, y: number, z: number): boolean {
    const recordIndex = this.firstRecords[entry];
    return this.coordinate(recordIndex, 0) === x
      && this.coordinate(recordIndex, 1) === y
      && this.coordinate(recordIndex, 2) === z;
  }

  private coordinate(recordIndex: number, axis: 0 | 1 | 2): number {
    const offset = UGCA_HEADER_SIZE + recordIndex * UGCA_RECORD_STRIDE;
    if (this.kind === TRIPLE_ACTOR_CHUNK) {
      return Math.floor(viewFloat(this.view, offset, axis) / ACTOR_CHUNK_CELL_SIZE);
    }
    let cell: number;
    if (axis === 0) cell = voxelCellX(this.view.getFloat32(offset + 8, true));
    else if (axis === 1) cell = voxelCellY(this.view.getFloat32(offset + 16, true));
    else cell = voxelCellZ(this.view.getFloat32(offset + 12, true));
    return this.kind === TRIPLE_VOXEL_CHUNK ? Math.floor(cell / VOXEL_SOURCE_CHUNK_SIZE) : cell;
  }

  private hash(x: number, y: number, z: number): number {
    let hash = 0x811c9dc5;
    hash = this.mixNumber(hash, x);
    hash = this.mixNumber(hash, y);
    hash = this.mixNumber(hash, z);
    // FNV alone has weak low bits for adjacent integer-valued doubles, while
    // the power-of-two table selects exactly those bits. Avalanche all 32 bits
    // before masking so dense voxel grids keep short probe chains.
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x7feb352d);
    hash ^= hash >>> 15;
    hash = Math.imul(hash, 0x846ca68b);
    return (hash ^ (hash >>> 16)) >>> 0;
  }

  private mixNumber(hash: number, value: number): number {
    // String keys treated -0 as 0; normalize it before hashing the float bits.
    this.hashFloat[0] = value === 0 ? 0 : value;
    hash = Math.imul(hash ^ this.hashWords[0], 0x01000193);
    return Math.imul(hash ^ this.hashWords[1], 0x01000193);
  }

  private resizeSlots(capacity: number): void {
    this.slots = new Uint32Array(capacity);
    for (let entry = 0; entry < this.sizeValue; entry += 1) {
      const recordIndex = this.firstRecords[entry];
      const x = this.coordinate(recordIndex, 0);
      const y = this.coordinate(recordIndex, 1);
      const z = this.coordinate(recordIndex, 2);
      this.slots[this.findSlot(x, y, z)] = entry + 1;
    }
  }

  private ensureEntryCapacity(required: number): void {
    if (required <= this.firstRecords.length) return;
    const capacity = Math.max(required, this.firstRecords.length * 2);
    const firstRecords = new Uint32Array(capacity);
    const counts = new Uint32Array(capacity);
    firstRecords.set(this.firstRecords);
    counts.set(this.counts);
    this.firstRecords = firstRecords;
    this.counts = counts;
  }
}

function viewFloat(view: DataView, offset: number, axis: 0 | 1 | 2): number {
  return view.getFloat32(offset + 8 + axis * 4, true);
}

interface ActorOutputPlan {
  chunks: DecodedChunk[];
  byEntry: Array<DecodedChunk | undefined>;
  cursors: Uint32Array;
}

function allocateActorOutputs(index: RecordTripleIndex): ActorOutputPlan {
  const chunks: DecodedChunk[] = [];
  const byEntry = new Array<DecodedChunk | undefined>(index.size);
  const cursors = new Uint32Array(index.size);
  for (let entry = 0; entry < index.size; entry += 1) {
    const count = index.countAt(entry);
    if (count === 0) continue;
    const chunk: DecodedChunk = {
      key: index.keyAt(entry),
      matrices: new Float32Array(count * 16),
      colors: new Float32Array(count * 3),
      recordIndexes: new Uint32Array(count),
      itemIds: new Uint16Array(count),
      bounds: [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity],
    };
    byEntry[entry] = chunk;
    chunks.push(chunk);
  }
  return { chunks, byEntry, cursors };
}

interface VoxelOutputPlan {
  batches: VoxelSourceBatch[];
  byEntry: Array<VoxelSourceBatch | undefined>;
  cursors: Uint32Array;
}

function allocateVoxelOutputs(index: RecordTripleIndex | null): VoxelOutputPlan {
  if (index === null) return { batches: [], byEntry: [], cursors: new Uint32Array(0) };
  const batches: VoxelSourceBatch[] = [];
  const byEntry = new Array<VoxelSourceBatch | undefined>(index.size);
  const cursors = new Uint32Array(index.size);
  for (let entry = 0; entry < index.size; entry += 1) {
    const count = index.countAt(entry);
    const batch: VoxelSourceBatch = {
      key: index.keyAt(entry),
      origin: index.originAt(entry),
      recordIndexes: new Uint32Array(count),
      cells: new Uint16Array(count * 3),
      itemIds: new Uint16Array(count),
      colors: new Uint8Array(count * 3),
      rotations: new Uint8Array(count),
    };
    byEntry[entry] = batch;
    batches.push(batch);
  }
  return { batches, byEntry, cursors };
}

/** Decode ordinary actors and conservatively divert strict cube candidates. */
// 中文：多趟扫描，先校验与分流，再按精确计数分配并填充。
export function decodeActorScene(
  actorBuffer: ArrayBuffer,
  paintableItemIds: number[] | null = null,
  dyeMasks: readonly (readonly [number, number])[] | null = null,
  eligibleItemIds: readonly number[] | null = null,
): DecodedActorScene {
  const header = readActorHeader(actorBuffer);
  const view = new DataView(actorBuffer);
  const paintable = paintableItemIds === null ? null : new Set(paintableItemIds);
  const masks = dyeMasks === null ? null : new Map<number, number>();
  if (masks !== null) {
    for (const [itemId, mask] of dyeMasks!) masks.set(itemId, mask);
  }
  const eligible = eligibleItemIds === null ? null : new Set(eligibleItemIds);
  const routes = eligible === null ? null : new Uint8Array(header.count);
  const actorChunks = new RecordTripleIndex(
    view,
    TRIPLE_ACTOR_CHUNK,
    Math.min(header.count, 256),
  );
  let spatialCandidates = 0;

  // Pass 1 validates source-order fields, preserves actor-chunk first sight,
  // and records only one route byte per actor. Candidate cell keys are rebuilt
  // in the next pass after their exact count is known.
  for (let index = 0; index < header.count; index += 1) {
    const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
    if (view.getUint8(offset + 7) & ~UGCA_FLAG_MASK) throw new Error("Unsupported UGCA record flags");
    const x = view.getFloat32(offset + 8, true);
    const y = view.getFloat32(offset + 12, true);
    const z = view.getFloat32(offset + 16, true);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error("UGCA has a non-finite position");
    }
    const itemId = view.getUint16(offset + 4, true);
    if (itemId === MOSA_SETTINGS_ITEM_ID) continue;
    actorChunks.internOnly(index,
      Math.floor(x / ACTOR_CHUNK_CELL_SIZE),
      Math.floor(y / ACTOR_CHUNK_CELL_SIZE),
      Math.floor(z / ACTOR_CHUNK_CELL_SIZE));

    if (routes === null) continue;
    if (!eligible!.has(itemId) || view.getUint8(offset + 6) !== 1) continue;
    const scaleX = view.getFloat32(offset + 36, true);
    const scaleY = view.getFloat32(offset + 40, true);
    const scaleZ = view.getFloat32(offset + 44, true);
    if (
      !Number.isFinite(scaleX) || !nearUnit(scaleX)
      || !Number.isFinite(scaleY) || !nearUnit(scaleY)
      || !Number.isFinite(scaleZ) || !nearUnit(scaleZ)
    ) continue;
    const cellX = voxelCellX(x);
    const cellY = voxelCellY(z);
    const cellZ = voxelCellZ(y);
    if (!isVoxelCellPosition(x, y, z, cellX, cellY, cellZ)) continue;
    const quaternionX = view.getFloat32(offset + 20, true);
    const quaternionY = view.getFloat32(offset + 24, true);
    const quaternionZ = view.getFloat32(offset + 28, true);
    const quaternionW = view.getFloat32(offset + 32, true);
    if (
      !Number.isFinite(quaternionX) || !Number.isFinite(quaternionY)
      || !Number.isFinite(quaternionZ) || !Number.isFinite(quaternionW)
    ) throw new Error("UGCA has a non-finite transform");
    spatialCandidates += 1;
    // Every spatial candidate is counted below, including a rotation or colour
    // this compact renderer cannot express. That keeps overlaps on one path.
    routes[index] = isVoxelIdentityComponents(
      quaternionX,
      quaternionY,
      quaternionZ,
      quaternionW,
      VOXEL_IDENTITY_QUATERNION_TOLERANCE,
    ) && compactVoxelColor(view, offset, itemId, paintable, masks) >= 0
      ? ROUTE_COMPACT_CANDIDATE
      : ROUTE_SPATIAL_ORDINARY;
  }

  let voxelChunks: RecordTripleIndex | null = null;
  if (routes !== null && spatialCandidates > 0) {
    voxelChunks = new RecordTripleIndex(view, TRIPLE_VOXEL_CELL, spatialCandidates);
    // Pass 2 builds exact cell multiplicities with numeric keys.
    for (let index = 0; index < header.count; index += 1) {
      if (routes[index] === 0) continue;
      const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
      voxelChunks.increment(index,
        voxelCellX(view.getFloat32(offset + 8, true)),
        voxelCellY(view.getFloat32(offset + 16, true)),
        voxelCellZ(view.getFloat32(offset + 12, true)));
    }
  }

  let voxelCount = 0;
  // Pass 3 resolves overlap routing and obtains exact ordinary chunk counts.
  for (let index = 0; index < header.count; index += 1) {
    const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
    if (view.getUint16(offset + 4, true) === MOSA_SETTINGS_ITEM_ID) continue;
    if (routes !== null && routes[index] === ROUTE_COMPACT_CANDIDATE) {
      const cellX = voxelCellX(view.getFloat32(offset + 8, true));
      const cellY = voxelCellY(view.getFloat32(offset + 16, true));
      const cellZ = voxelCellZ(view.getFloat32(offset + 12, true));
      if (voxelChunks!.countFor(cellX, cellY, cellZ) === 1) {
        routes[index] = ROUTE_VOXEL;
        voxelCount += 1;
        continue;
      }
    }
    actorChunks.incrementExisting(
      Math.floor(view.getFloat32(offset + 8, true) / ACTOR_CHUNK_CELL_SIZE),
      Math.floor(view.getFloat32(offset + 12, true) / ACTOR_CHUNK_CELL_SIZE),
      Math.floor(view.getFloat32(offset + 16, true) / ACTOR_CHUNK_CELL_SIZE),
    );
  }

  if (voxelCount > 0) {
    voxelChunks!.reset(TRIPLE_VOXEL_CHUNK);
    // Pass 4 establishes voxel-batch first sight and exact destination sizes.
    for (let index = 0; index < header.count; index += 1) {
      if (routes![index] !== ROUTE_VOXEL) continue;
      const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
      voxelChunks!.increment(index,
        Math.floor(voxelCellX(view.getFloat32(offset + 8, true)) / VOXEL_SOURCE_CHUNK_SIZE),
        Math.floor(voxelCellY(view.getFloat32(offset + 16, true)) / VOXEL_SOURCE_CHUNK_SIZE),
        Math.floor(voxelCellZ(view.getFloat32(offset + 12, true)) / VOXEL_SOURCE_CHUNK_SIZE));
    }
  } else {
    voxelChunks = null;
  }

  const actorOutput = allocateActorOutputs(actorChunks);
  const voxelOutput = allocateVoxelOutputs(voxelChunks);

  // Pass 5 fills exact arrays in source order; no growable per-record entries
  // or intermediate candidate objects survive this loop.
  for (let recordIndex = 0; recordIndex < header.count; recordIndex += 1) {
    const offset = UGCA_HEADER_SIZE + recordIndex * UGCA_RECORD_STRIDE;
    if (view.getUint16(offset + 4, true) === MOSA_SETTINGS_ITEM_ID) continue;
    if (routes !== null && routes[recordIndex] === ROUTE_VOXEL) {
      const cellX = voxelCellX(view.getFloat32(offset + 8, true));
      const cellY = voxelCellY(view.getFloat32(offset + 16, true));
      const cellZ = voxelCellZ(view.getFloat32(offset + 12, true));
      const entry = voxelChunks!.lookup(
        Math.floor(cellX / VOXEL_SOURCE_CHUNK_SIZE),
        Math.floor(cellY / VOXEL_SOURCE_CHUNK_SIZE),
        Math.floor(cellZ / VOXEL_SOURCE_CHUNK_SIZE),
      );
      const batch = voxelOutput.byEntry[entry]!;
      const instanceIndex = voxelOutput.cursors[entry];
      voxelOutput.cursors[entry] += 1;
      const cellOffset = instanceIndex * 3;
      const color = compactVoxelColor(
        view,
        offset,
        view.getUint16(offset + 4, true),
        paintable,
        masks,
      );
      batch.recordIndexes[instanceIndex] = recordIndex;
      batch.itemIds[instanceIndex] = view.getUint16(offset + 4, true);
      batch.cells[cellOffset] = cellX - batch.origin[0];
      batch.cells[cellOffset + 1] = cellY - batch.origin[1];
      batch.cells[cellOffset + 2] = cellZ - batch.origin[2];
      batch.colors[cellOffset] = (color >>> 16) & 0xff;
      batch.colors[cellOffset + 1] = (color >>> 8) & 0xff;
      batch.colors[cellOffset + 2] = color & 0xff;
      // Rotations remain zero until the persisted quaternion mapping is proven.
      continue;
    }

    const entry = actorChunks.lookup(
      Math.floor(view.getFloat32(offset + 8, true) / ACTOR_CHUNK_CELL_SIZE),
      Math.floor(view.getFloat32(offset + 12, true) / ACTOR_CHUNK_CELL_SIZE),
      Math.floor(view.getFloat32(offset + 16, true) / ACTOR_CHUNK_CELL_SIZE),
    );
    const chunk = actorOutput.byEntry[entry]!;
    const instanceIndex = actorOutput.cursors[entry];
    actorOutput.cursors[entry] += 1;
    const matrixOffset = instanceIndex * 16;
    const colorOffset = instanceIndex * 3;
    const itemId = view.getUint16(offset + 4, true);
    writeActorMatrix(chunk.matrices, matrixOffset, view, offset);
    writeInstanceColor(chunk.colors, colorOffset, view, offset, itemId, paintable, masks);
    chunk.recordIndexes[instanceIndex] = recordIndex;
    chunk.itemIds[instanceIndex] = itemId;
    expandBounds(chunk.matrices, matrixOffset, chunk.bounds);
  }

  return { chunks: actorOutput.chunks, voxelBatches: voxelOutput.batches };
}

function nearUnit(value: number): boolean {
  return Math.abs(value - 1) <= VOXEL_TRANSFORM_TOLERANCE;
}

/** Legacy synchronous API: without a whitelist every record remains ordinary. */
// 中文：无白名单的兼容入口，全部记录走普通路径。
export function decodeActors(
  actorBuffer: ArrayBuffer,
  paintableItemIds: number[] | null = null,
  dyeMasks: readonly (readonly [number, number])[] | null = null,
): DecodedChunk[] {
  return decodeActorScene(actorBuffer, paintableItemIds, dyeMasks, null).chunks;
}

/** Every unique result buffer the decoder Worker hands to the main thread. */
// 中文：收集需转移的缓冲区并去重，避免重复转移成错。
export function decodedActorTransferList(decoded: DecodedActorScene): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  const add = (view: ArrayBufferView): void => {
    if (view.buffer instanceof ArrayBuffer) buffers.add(view.buffer);
  };
  for (const chunk of decoded.chunks) {
    add(chunk.matrices);
    add(chunk.colors);
    add(chunk.recordIndexes);
    add(chunk.itemIds);
  }
  for (const batch of decoded.voxelBatches) {
    add(batch.recordIndexes);
    add(batch.cells);
    add(batch.itemIds);
    add(batch.colors);
    add(batch.rotations);
  }
  return Array.from(buffers);
}
