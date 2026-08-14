import { describe, expect, it } from "vitest";
import { ChunkedCellIndex, decodeCellOwner, encodeCellOwner } from "../editor/chunkedCellIndex";

describe("ChunkedCellIndex", () => {
  it("round-trips source and added editor ids without using zero", () => {
    for (const id of [0, 1, 684_530, -1, -2, -100_000]) {
      const handle = encodeCellOwner(id);
      expect(handle).not.toBe(0);
      expect(decodeCellOwner(handle)).toBe(id);
    }
    expect(decodeCellOwner(0)).toBeNull();
  });

  it("allocates chunks lazily and releases empty chunks", () => {
    const index = new ChunkedCellIndex({ x: 256, y: 256, z: 128 });
    expect(index.slotTable).toHaveLength(2048);
    expect(index.allocatedChunkCount).toBe(0);

    expect(index.set([0, 0, 0], 0)).toBeNull();
    expect(index.set([15, 15, 15], -1)).toBeNull();
    expect(index.set([16, 0, 0], 42)).toBeNull();
    expect(index.size).toBe(3);
    expect(index.allocatedChunkCount).toBe(2);
    expect(index.get([15, 15, 15])).toBe(-1);

    expect(index.set([15, 15, 15], 7)).toBe(-1);
    expect(index.size).toBe(3);
    expect(index.delete([0, 0, 0])).toBe(0);
    expect(index.delete([15, 15, 15])).toBe(7);
    expect(index.allocatedChunkCount).toBe(1);
    expect(index.delete([16, 0, 0])).toBe(42);
    expect(index.allocatedChunkCount).toBe(0);
  });

  it("enumerates occupied cells across partial edge chunks", () => {
    const index = new ChunkedCellIndex({ x: 17, y: 18, z: 19 });
    index.set([16, 17, 18], -4);
    index.set([0, 1, 2], 9);
    const found: Array<[number, number[]]> = [];
    index.forEach((id, cell) => found.push([id, cell]));
    expect(found).toEqual([
      [9, [0, 1, 2]],
      [-4, [16, 17, 18]],
    ]);
    expect(index.get([17, 0, 0])).toBeNull();
    expect(() => index.set([17, 0, 0], 1)).toThrow(RangeError);
  });

  it("resumes sparse occupied-bit walks and keeps a fixed deletion snapshot", () => {
    const index = new ChunkedCellIndex({ x: 32, y: 16, z: 16 });
    index.set([0, 0, 0], 0);
    index.set([15, 15, 15], 1);
    index.set([16, 0, 0], 2);
    index.set([17, 0, 0], 4);
    index.set([31, 15, 15], 3);
    const cursor = index.cursor();
    const found: number[] = [];

    expect(cursor.totalUnits).toBe(5);
    expect(cursor.take(1, (id) => found.push(id))).toBe(1);
    expect(found).toEqual([0]);

    // These were part of the cursor's original denominator. Removing them
    // turns their later visits into no-ops rather than shrinking progress.
    index.delete([15, 15, 15]);
    expect(cursor.take(2, (id) => found.push(id))).toBe(2);
    expect(found).toEqual([0, 2, 4]);
    index.delete([31, 15, 15]);
    expect(cursor.take(2, (id) => found.push(id))).toBe(2);
    expect(found).toEqual([0, 2, 4]);
  });

  it("marks only the home and direct face-neighbour chunks", () => {
    const index = new ChunkedCellIndex({ x: 64, y: 64, z: 64 });
    const home = index.chunkKeyOf([16, 31, 32]);
    const dirty = index.dirtyChunkKeys([16, 31, 32]);
    expect(dirty).toHaveLength(4);
    expect(dirty[0]).toBe(home);
    expect(new Set(dirty).size).toBe(4);
    expect(dirty.map((key) => index.chunkCoordinates(key))).toEqual([
      [1, 1, 2],
      [0, 1, 2],
      [1, 2, 2],
      [1, 1, 1],
    ]);
    expect(index.dirtyChunkKeys([1, 1, 1])).toHaveLength(1);
  });
});
