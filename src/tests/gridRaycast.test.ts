import { describe, expect, it } from "vitest";
import { ChunkedCellIndex } from "../editor/chunkedCellIndex";
import { raycastCellGrid } from "../editor/gridRaycast";

describe("raycastCellGrid", () => {
  it("maps scene axes to the map cell grid and returns the outward face", () => {
    const index = new ChunkedCellIndex({ x: 64, y: 64, z: 128 });
    index.set([3, 4, 5], 99);
    const hit = raycastCellGrid(index, [2, 5.5, -4.5], [-1, 0, 0]);
    expect(hit).toEqual({
      id: 99,
      hitCell: [3, 4, 5],
      adjacentCell: [2, 4, 5],
      distance: 5,
      normal: [1, 0, 0],
    });
  });

  it("works from the opposite direction and across chunk boundaries", () => {
    const index = new ChunkedCellIndex({ x: 32, y: 32, z: 32 });
    index.set([16, 15, 15], -8);
    const hit = raycastCellGrid(index, [-20, 15.5, -15.5], [1, 0, 0]);
    expect(hit?.id).toBe(-8);
    expect(hit?.hitCell).toEqual([16, 15, 15]);
    expect(hit?.adjacentCell).toEqual([17, 15, 15]);
    expect(hit?.normal).toEqual([-1, 0, 0]);
    expect(hit?.distance).toBe(3);
  });

  it("returns an occupied starting cell at zero distance", () => {
    const index = new ChunkedCellIndex({ x: 8, y: 8, z: 8 });
    index.set([1, 2, 3], 4);
    const hit = raycastCellGrid(index, [-1.5, 3.5, -2.5], [0, 1, 0]);
    expect(hit?.hitCell).toEqual([1, 2, 3]);
    expect(hit?.distance).toBe(0);
    expect(hit?.normal).toEqual([0, 0, 0]);
  });

  it("respects distance and actor eligibility", () => {
    const index = new ChunkedCellIndex({ x: 32, y: 32, z: 32 });
    index.set([2, 1, 1], 2);
    index.set([5, 1, 1], 5);
    const origin: [number, number, number] = [1, 1.5, -1.5];
    const direction: [number, number, number] = [-1, 0, 0];
    expect(raycastCellGrid(index, origin, direction, 2)).toBeNull();
    expect(raycastCellGrid(index, origin, direction, 10, (id) => id !== 2)?.id).toBe(5);
    expect(raycastCellGrid(index, origin, [-2, 0, 0], 10, (id) => id !== 2)?.distance).toBe(6);
  });

  it("rejects rays that miss the grid or have no direction", () => {
    const index = new ChunkedCellIndex({ x: 8, y: 8, z: 8 });
    index.set([0, 0, 0], 1);
    expect(raycastCellGrid(index, [1, 20, 1], [1, 0, 0])).toBeNull();
    expect(raycastCellGrid(index, [0, 0, 0], [0, 0, 0])).toBeNull();
  });
});
