// 中文：稀疏 16³ 分块的单元占用索引，用位掩码快速遍历已占用单元。
import type { MapGrid } from "../data/mapGrid";
import type { Cell } from "./cells";

export const CELL_CHUNK_SHIFT = 4;
export const CELL_CHUNK_SIZE = 1 << CELL_CHUNK_SHIFT;
export const CELL_CHUNK_MASK = CELL_CHUNK_SIZE - 1;
export const CELL_CHUNK_VOLUME = CELL_CHUNK_SIZE ** 3;
const CELL_CHUNK_MASK_WORDS = CELL_CHUNK_VOLUME >>> 5;

const ADDED_HANDLE_BIT = 0x80000000;
const HANDLE_PAYLOAD_MASK = 0x7fffffff;

// 中文：编码编辑器 id，保持 0 表示空单元。
/** Encode an editor id so zero remains the empty-cell sentinel. */
export function encodeCellOwner(id: number): number {
  if (!Number.isSafeInteger(id)) throw new Error(`Invalid editor id: ${id}`);
  if (id >= 0) {
    if (id >= HANDLE_PAYLOAD_MASK) throw new Error(`Source editor id is too large: ${id}`);
    return id + 1;
  }
  const ordinal = -id - 1;
  if (ordinal > HANDLE_PAYLOAD_MASK) throw new Error(`Added editor id is too small: ${id}`);
  return (ADDED_HANDLE_BIT | ordinal) >>> 0;
}

// 中文：解码占用值，0 返回 null。
export function decodeCellOwner(handle: number): number | null {
  const value = handle >>> 0;
  if (value === 0) return null;
  return (value & ADDED_HANDLE_BIT) !== 0
    ? -((value & HANDLE_PAYLOAD_MASK) + 1)
    : value - 1;
}

function chunkExtent(value: number): number {
  return Math.ceil(value / CELL_CHUNK_SIZE);
}

function cellOffset(x: number, y: number, z: number): number {
  return ((z & CELL_CHUNK_MASK) * CELL_CHUNK_SIZE + (y & CELL_CHUNK_MASK)) * CELL_CHUNK_SIZE
    + (x & CELL_CHUNK_MASK);
}

function lowestSetBitIndex(bits: number): number {
  return 31 - Math.clz32(bits & -bits);
}

// 中文：可分批恢复的占用单元遍历游标。
export interface ChunkedCellCursor {
  /** Occupied cells present when the cursor was created. */
  readonly totalUnits: number;
  /**
   * Consume up to `maxUnits` snapshot work items without allocating cells.
   * Deletions made between calls may turn a future item into a no-op, but do
   * not change the fixed progress total used by a cooperative edit job.
   */
  take(maxUnits: number, visit: (id: number, x: number, y: number, z: number) => void): number;
}

// 中文：分块稠密存储，只给已占用的块分配内存。
/**
 * Dense cells inside sparse 16-cubed chunks.
 *
 * The fixed slot table makes a lookup two array reads. Only occupied chunks
 * allocate their 16 KiB owner array, so large mostly-empty maps do not pay for
 * the full grid and hot cell walks avoid hundreds of thousands of Map nodes.
 */
export class ChunkedCellIndex {
  readonly chunkX: number;
  readonly chunkY: number;
  readonly chunkZ: number;
  readonly slotTable: Int32Array;

  private readonly chunks: Array<Uint32Array | null> = [];
  /** One bit per occupied offset, so sparse chunk walks skip zero owners. */
  private readonly chunkMasks: Array<Uint32Array | null> = [];
  private readonly chunkCounts: number[] = [];
  private readonly freeChunkSlots: number[] = [];
  private occupiedCount = 0;

  constructor(readonly grid: MapGrid) {
    this.chunkX = chunkExtent(grid.x);
    this.chunkY = chunkExtent(grid.y);
    this.chunkZ = chunkExtent(grid.z);
    this.slotTable = new Int32Array(this.chunkX * this.chunkY * this.chunkZ);
    this.slotTable.fill(-1);
  }

  get size(): number { return this.occupiedCount; }
  get allocatedChunkCount(): number { return this.chunks.length - this.freeChunkSlots.length; }

  contains(cell: Cell): boolean {
    return cell[0] >= 0 && cell[0] < this.grid.x
      && cell[1] >= 0 && cell[1] < this.grid.y
      && cell[2] >= 0 && cell[2] < this.grid.z;
  }

  chunkKeyOf(cell: Cell): number {
    if (!this.contains(cell)) return -1;
    return this.chunkKey(cell[0] >> CELL_CHUNK_SHIFT, cell[1] >> CELL_CHUNK_SHIFT, cell[2] >> CELL_CHUNK_SHIFT);
  }

  get(cell: Cell): number | null {
    const key = this.chunkKeyOf(cell);
    if (key < 0) return null;
    const slot = this.slotTable[key];
    if (slot < 0) return null;
    return decodeCellOwner(this.chunks[slot]![cellOffset(cell[0], cell[1], cell[2])]);
  }

  // 中文：写入占用；返回原值用于撤销。
  set(cell: Cell, id: number): number | null {
    const key = this.chunkKeyOf(cell);
    if (key < 0) throw new RangeError(`Cell is outside the map grid: ${cell.join(",")}`);
    let slot = this.slotTable[key];
    if (slot < 0) slot = this.allocateChunk(key);
    const chunk = this.chunks[slot]!;
    const offset = cellOffset(cell[0], cell[1], cell[2]);
    const previous = decodeCellOwner(chunk[offset]);
    chunk[offset] = encodeCellOwner(id);
    if (previous === null) {
      this.chunkMasks[slot]![offset >>> 5] |= 1 << (offset & 31);
      this.chunkCounts[slot] += 1;
      this.occupiedCount += 1;
    }
    return previous;
  }

  // 中文：删除占用，块空时回收槽位。
  delete(cell: Cell): number | null {
    const key = this.chunkKeyOf(cell);
    if (key < 0) return null;
    const slot = this.slotTable[key];
    if (slot < 0) return null;
    const chunk = this.chunks[slot]!;
    const offset = cellOffset(cell[0], cell[1], cell[2]);
    const previous = decodeCellOwner(chunk[offset]);
    if (previous === null) return null;
    chunk[offset] = 0;
    this.chunkMasks[slot]![offset >>> 5] &= ~(1 << (offset & 31));
    this.chunkCounts[slot] -= 1;
    this.occupiedCount -= 1;
    if (this.chunkCounts[slot] === 0) this.releaseChunk(key, slot);
    return previous;
  }

  clear(): void {
    this.slotTable.fill(-1);
    this.chunks.length = 0;
    this.chunkMasks.length = 0;
    this.chunkCounts.length = 0;
    this.freeChunkSlots.length = 0;
    this.occupiedCount = 0;
  }

  // 中文：借助块掩码遍历全部已占用单元。
  forEach(visit: (id: number, cell: Cell) => void): void {
    for (let key = 0; key < this.slotTable.length; key += 1) {
      const slot = this.slotTable[key];
      if (slot < 0) continue;
      const [chunkX, chunkY, chunkZ] = this.chunkCoordinates(key);
      const owners = this.chunks[slot]!;
      const mask = this.chunkMasks[slot]!;
      for (let word = 0; word < mask.length; word += 1) {
        let bits = mask[word] >>> 0;
        while (bits !== 0) {
          const offset = (word << 5) + lowestSetBitIndex(bits);
          const id = decodeCellOwner(owners[offset]);
          if (id !== null) {
            const localX = offset & CELL_CHUNK_MASK;
            const localY = (offset >> CELL_CHUNK_SHIFT) & CELL_CHUNK_MASK;
            const localZ = offset >> (CELL_CHUNK_SHIFT * 2);
            visit(id, [
              (chunkX << CELL_CHUNK_SHIFT) + localX,
              (chunkY << CELL_CHUNK_SHIFT) + localY,
              (chunkZ << CELL_CHUNK_SHIFT) + localZ,
            ]);
          }
          bits = (bits & (bits - 1)) >>> 0;
        }
      }
    }
  }

  // 中文：创建可断点续遍历的游标。
  /** A resumable occupied-cell walk used by large-region edit jobs. */
  cursor(): ChunkedCellCursor {
    const totalUnits = this.occupiedCount;
    let consumedUnits = 0;
    let key = 0;
    let owners: Uint32Array | null = null;
    let mask: Uint32Array | null = null;
    let word = 0;
    let bits = 0;
    let chunkX = 0;
    let chunkY = 0;
    let chunkZ = 0;

    const enterNextChunk = (): boolean => {
      while (key < this.slotTable.length) {
        const currentKey = key;
        key += 1;
        const slot = this.slotTable[currentKey];
        if (slot < 0) continue;
        owners = this.chunks[slot];
        mask = this.chunkMasks[slot];
        if (!owners || !mask) continue;
        [chunkX, chunkY, chunkZ] = this.chunkCoordinates(currentKey);
        word = 0;
        bits = 0;
        return true;
      }
      owners = null;
      mask = null;
      return false;
    };

    const nextOffset = (): number | null => {
      while (true) {
        if (bits !== 0) {
          const offset = ((word - 1) << 5) + lowestSetBitIndex(bits);
          bits = (bits & (bits - 1)) >>> 0;
          return offset;
        }
        if (mask && word < mask.length) {
          bits = mask[word] >>> 0;
          word += 1;
          continue;
        }
        if (!enterNextChunk()) return null;
      }
    };

    return {
      totalUnits,
      take: (maxUnits, visit) => {
        if (!Number.isSafeInteger(maxUnits) || maxUnits < 0) {
          throw new RangeError("Chunked cell cursor batch size must be a non-negative safe integer");
        }
        const requested = Math.min(maxUnits, totalUnits - consumedUnits);
        let walked = 0;
        while (walked < requested) {
          const offset = nextOffset();
          if (offset === null) break;
          walked += 1;
          const id = decodeCellOwner(owners![offset]);
          if (id === null) continue;
          const localX = offset & CELL_CHUNK_MASK;
          const localY = (offset >> CELL_CHUNK_SHIFT) & CELL_CHUNK_MASK;
          const localZ = offset >> (CELL_CHUNK_SHIFT * 2);
          visit(
            id,
            (chunkX << CELL_CHUNK_SHIFT) + localX,
            (chunkY << CELL_CHUNK_SHIFT) + localY,
            (chunkZ << CELL_CHUNK_SHIFT) + localZ,
          );
        }
        // Future entries erased by an earlier batch still count toward the
        // immutable progress snapshot, so a runner never waits on a shrinking
        // index or changes its cancellation denominator halfway through.
        consumedUnits += requested;
        return requested;
      },
    };
  }

  // 中文：返回单元变更影响到的相邻块键。
  /** Home chunk plus face-neighbours affected by a boundary cell mutation. */
  dirtyChunkKeys(cell: Cell): number[] {
    const home = this.chunkKeyOf(cell);
    if (home < 0) return [];
    const cx = cell[0] >> CELL_CHUNK_SHIFT;
    const cy = cell[1] >> CELL_CHUNK_SHIFT;
    const cz = cell[2] >> CELL_CHUNK_SHIFT;
    const keys = [home];
    const append = (x: number, y: number, z: number): void => {
      if (x < 0 || x >= this.chunkX || y < 0 || y >= this.chunkY || z < 0 || z >= this.chunkZ) return;
      keys.push(this.chunkKey(x, y, z));
    };
    if ((cell[0] & CELL_CHUNK_MASK) === 0) append(cx - 1, cy, cz);
    else if ((cell[0] & CELL_CHUNK_MASK) === CELL_CHUNK_MASK) append(cx + 1, cy, cz);
    if ((cell[1] & CELL_CHUNK_MASK) === 0) append(cx, cy - 1, cz);
    else if ((cell[1] & CELL_CHUNK_MASK) === CELL_CHUNK_MASK) append(cx, cy + 1, cz);
    if ((cell[2] & CELL_CHUNK_MASK) === 0) append(cx, cy, cz - 1);
    else if ((cell[2] & CELL_CHUNK_MASK) === CELL_CHUNK_MASK) append(cx, cy, cz + 1);
    return keys;
  }

  chunkCoordinates(key: number): [number, number, number] {
    if (key < 0 || key >= this.slotTable.length) throw new RangeError(`Invalid chunk key: ${key}`);
    const x = key % this.chunkX;
    const yz = Math.floor(key / this.chunkX);
    const y = yz % this.chunkY;
    return [x, y, Math.floor(yz / this.chunkY)];
  }

  private chunkKey(x: number, y: number, z: number): number {
    return (z * this.chunkY + y) * this.chunkX + x;
  }

  private allocateChunk(key: number): number {
    const reused = this.freeChunkSlots.pop();
    const slot = reused ?? this.chunks.length;
    const chunk = new Uint32Array(CELL_CHUNK_VOLUME);
    const mask = new Uint32Array(CELL_CHUNK_MASK_WORDS);
    if (reused === undefined) {
      this.chunks.push(chunk);
      this.chunkMasks.push(mask);
      this.chunkCounts.push(0);
    } else {
      this.chunks[slot] = chunk;
      this.chunkMasks[slot] = mask;
      this.chunkCounts[slot] = 0;
    }
    this.slotTable[key] = slot;
    return slot;
  }

  private releaseChunk(key: number, slot: number): void {
    this.slotTable[key] = -1;
    this.chunks[slot] = null;
    this.chunkMasks[slot] = null;
    this.freeChunkSlots.push(slot);
  }
}
