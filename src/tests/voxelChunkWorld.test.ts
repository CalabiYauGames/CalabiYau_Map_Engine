// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { EditorActor } from "../editor/actors";
import { actorRenderChange } from "../editor/editDelta";
import { VoxelChunkWorld, type VoxelSourceBatch, type VoxelSurfaceResolver } from "../scene/voxels/voxelChunkWorld";
import { runVoxelMeshRequest } from "../scene/voxels/voxelMesherProtocol";

const GRID = { x: 32, y: 16, z: 16 };

const resolver: VoxelSurfaceResolver = {
  surfaceFor: (itemId, color) => itemId === 1
    ? { assetKey: "cube", materialKey: `${itemId}:${color.join(",")}` }
    : null,
  colorForActor: (actor) => actor.color === null
    ? [255, 255, 255]
    : actor.color.map((channel) => Math.round(channel * 255)) as [number, number, number],
};

function source(entries: readonly { id: number; cell: [number, number, number]; color?: [number, number, number] }[]): VoxelSourceBatch {
  return {
    recordIndexes: Uint32Array.from(entries.map((entry) => entry.id)),
    cells: Uint16Array.from(entries.flatMap((entry) => entry.cell)),
    itemIds: Uint16Array.from(entries.map(() => 1)),
    colors: Uint8Array.from(entries.flatMap((entry) => entry.color ?? [255, 255, 255])),
  };
}

function ordinalCell(index: number, width: number, height: number): [number, number, number] {
  return [index % width, Math.floor(index / width) % height, Math.floor(index / (width * height))];
}

function denseSource(count: number, width: number, height: number): VoxelSourceBatch {
  const recordIndexes = new Uint32Array(count);
  const cells = new Uint16Array(count * 3);
  const itemIds = new Uint16Array(count);
  const colors = new Uint8Array(count * 3);
  itemIds.fill(1);
  colors.fill(255);
  for (let id = 0; id < count; id += 1) {
    recordIndexes[id] = id;
    cells.set(ordinalCell(id, width, height), id * 3);
  }
  return { recordIndexes, cells, itemIds, colors };
}

interface WorldStorage {
  sourceCells: Int32Array;
  sourceDescriptorIds: Uint32Array;
  sparseSourceById: Map<number, unknown>;
  currentSourceOverrides: Map<number, unknown>;
  addedById: Map<number, unknown>;
  descriptorByKey: Map<number, number>;
}

function storageOf(world: VoxelChunkWorld): WorldStorage {
  return world as unknown as WorldStorage;
}

function actor(id: number, cell: [number, number, number], itemId = 1): EditorActor {
  return { id, itemId, actorId: 100 + Math.abs(id), transform: { mode: 1, cell, rotationIndex: 0 }, color: null, params: [] };
}

function mesh(world: VoxelChunkWorld, key: string, requestId = 1) {
  const chunk = world.meshJob(key)!;
  return runVoxelMeshRequest({ type: "mesh", session: 1, requestId, ...chunk.job });
}

describe("VoxelChunkWorld", () => {
  it("releases a compact voxel when edited dye requires an ordinary float instance", () => {
    const floatAwareResolver: VoxelSurfaceResolver = {
      ...resolver,
      colorForActor: (value) => value.color === null ? [255, 255, 255] : null,
    };
    const world = new VoxelChunkWorld(GRID, floatAwareResolver, source([{ id: 10, cell: [1, 0, 0] }]));
    const original = actor(10, [1, 0, 0]);
    const fractional = { ...original, color: [0.25, 1000000, -2] as [number, number, number] };
    expect(world.applyChanges([actorRenderChange(10, original, fractional)!])).toEqual(["0:0:0"]);
    expect(world.cellOf(10)).toBeNull();
    expect(world.occupancy.get([1, 0, 0])).toBeNull();
    expect(world.actorCount).toBe(0);
    world.applyChanges([actorRenderChange(10, fractional, original)!]);
    expect(world.cellOf(10)).toEqual([1, 0, 0]);
  });

  it("builds chunk halos that cull faces across a chunk boundary", () => {
    const world = new VoxelChunkWorld(GRID, resolver, source([
      { id: 10, cell: [15, 0, 0] },
      { id: 11, cell: [16, 0, 0] },
    ]));

    expect(world.initialChunkKeys.sort()).toEqual(["0:0:0", "1:0:0"]);
    expect(mesh(world, "0:0:0").quadCount).toBe(5);
    expect(mesh(world, "1:0:0").quadCount).toBe(5);
    expect(world.occupancy.get([15, 0, 0])).toBe(10);
    expect(world.occupancy.get([16, 0, 0])).toBe(11);
  });

  it("marks both boundary-related chunks and rejects their old halo revisions", () => {
    const world = new VoxelChunkWorld(GRID, resolver, source([
      { id: 10, cell: [15, 0, 0] },
      { id: 11, cell: [16, 0, 0] },
    ]));
    const before = mesh(world, "1:0:0", 1);
    const change = actorRenderChange(10, actor(10, [15, 0, 0]), null)!;

    expect(world.applyChanges([change]).sort()).toEqual(["0:0:0", "1:0:0"]);
    expect(world.correlationIsCurrent(before)).toBe(false);
    expect(mesh(world, "1:0:0", 2).quadCount).toBe(6);
    expect(world.occupancy.get([15, 0, 0])).toBeNull();
    expect(world.actorCount).toBe(1);
  });

  it("repaints a boundary voxel without invalidating its solid neighbour halo", () => {
    const world = new VoxelChunkWorld(GRID, resolver, source([
      { id: 10, cell: [15, 0, 0] },
      { id: 11, cell: [16, 0, 0] },
    ]));
    const homeBefore = mesh(world, "0:0:0", 1);
    const neighbourBefore = mesh(world, "1:0:0", 2);
    const painted = {
      ...actor(10, [15, 0, 0]),
      color: [10, 20, 30].map((channel) => Math.fround(channel / 255)) as [number, number, number],
    };

    expect(world.applyChanges([actorRenderChange(10, undefined, painted)!])).toEqual(["0:0:0"]);
    expect(world.correlationIsCurrent(homeBefore)).toBe(false);
    expect(world.correlationIsCurrent(neighbourBefore)).toBe(true);
    expect(world.occupancy.get([15, 0, 0])).toBe(10);
    expect(world.occupancy.get([16, 0, 0])).toBe(11);
    expect(world.cellOf(10)).toEqual([15, 0, 0]);
    expect(world.actorCount).toBe(2);
  });

  it("still invalidates a neighbour halo when a boundary voxel moves", () => {
    const original = actor(10, [15, 0, 0]);
    const moved = actor(10, [14, 0, 0]);
    const world = new VoxelChunkWorld(GRID, resolver, source([
      { id: 10, cell: [15, 0, 0] },
      { id: 11, cell: [17, 0, 0] },
    ]));
    const neighbourBefore = mesh(world, "1:0:0", 1);

    expect(world.applyChanges([actorRenderChange(10, original, moved)!]).sort())
      .toEqual(["0:0:0", "1:0:0"]);
    expect(world.correlationIsCurrent(neighbourBefore)).toBe(false);
    expect(world.occupancy.get([15, 0, 0])).toBeNull();
    expect(world.occupancy.get([14, 0, 0])).toBe(10);
    expect(world.cellOf(10)).toEqual([14, 0, 0]);
    expect(world.actorCount).toBe(2);
  });

  it("moves an edited voxel and restores its source state on undo", () => {
    const original = actor(4, [1, 2, 3]);
    const moved = actor(4, [4, 5, 6]);
    const world = new VoxelChunkWorld(GRID, resolver, source([{ id: 4, cell: [1, 2, 3] }]));

    world.applyChanges([actorRenderChange(4, original, moved)!]);
    expect(world.cellOf(4)).toEqual([4, 5, 6]);
    expect(world.occupancy.get([1, 2, 3])).toBeNull();

    world.applyChanges([actorRenderChange(4, moved, undefined)!]);
    expect(world.cellOf(4)).toEqual([1, 2, 3]);
    expect(world.occupancy.get([1, 2, 3])).toBe(4);
  });

  it("keeps origin-adjusted source coordinates through a move and reset", () => {
    const batch = source([{ id: 7, cell: [1, 2, 3] }]);
    const world = new VoxelChunkWorld(GRID, resolver, { ...batch, origin: [16, 4, 2] });
    const original = actor(7, [17, 6, 5]);
    const moved = actor(7, [18, 6, 5]);

    expect(world.cellOf(7)).toEqual([17, 6, 5]);
    world.applyChanges([actorRenderChange(7, original, moved)!]);
    expect(world.cellOf(7)).toEqual([18, 6, 5]);

    world.resetEdits([], []);
    expect(world.cellOf(7)).toEqual([17, 6, 5]);
    expect(world.occupancy.get([17, 6, 5])).toBe(7);
  });

  it.each([
    ["positive", 1, [0, 1, 2]],
    ["negative", -1, [2, 1, 0]],
  ] as const)("moves adjacent voxels in the %s direction regardless of change order", (_label, delta, order) => {
    const cells = [[4, 0, 0], [5, 0, 0], [6, 0, 0]] as const;
    const world = new VoxelChunkWorld(GRID, resolver, source(cells.map((cell, id) => ({ id, cell: [...cell] }))));

    world.applyChanges(order.map((id) => actorRenderChange(
      id,
      actor(id, [...cells[id]]),
      actor(id, [cells[id][0] + delta, 0, 0]),
    )!));

    for (let id = 0; id < cells.length; id += 1) {
      const moved: [number, number, number] = [cells[id][0] + delta, 0, 0];
      expect(world.cellOf(id)).toEqual(moved);
      expect(world.occupancy.get(moved)).toBe(id);
    }
    expect(world.occupancy.get([delta > 0 ? 4 : 6, 0, 0])).toBeNull();
    expect(world.actorCount).toBe(3);
  });

  it("round-trips an adjacent batch when reversing direction", () => {
    const cells = [[4, 0, 0], [5, 0, 0], [6, 0, 0]] as const;
    const shifted = cells.map((cell) => [cell[0] - 1, 0, 0] as [number, number, number]);
    const world = new VoxelChunkWorld(GRID, resolver, source(cells.map((cell, id) => ({ id, cell: [...cell] }))));

    world.applyChanges(cells.map((cell, id) => actorRenderChange(
      id,
      actor(id, [...cell]),
      actor(id, shifted[id]),
    )!));
    world.applyChanges(cells.map((cell, id) => actorRenderChange(
      id,
      actor(id, shifted[id]),
      actor(id, [...cell]),
    )!));

    for (let id = 0; id < cells.length; id += 1) {
      expect(world.cellOf(id)).toEqual(cells[id]);
      expect(world.occupancy.get([...cells[id]])).toBe(id);
    }
    expect(world.occupancy.get([3, 0, 0])).toBeNull();
  });

  it("restores adjacent moved overrides to their source cells in one reset", () => {
    const cells = [[4, 0, 0], [5, 0, 0], [6, 0, 0]] as const;
    const shifted = cells.map((cell) => [cell[0] - 1, 0, 0] as [number, number, number]);
    const world = new VoxelChunkWorld(GRID, resolver, source(cells.map((cell, id) => ({ id, cell: [...cell] }))));
    world.applyChanges(cells.map((cell, id) => actorRenderChange(
      id,
      actor(id, [...cell]),
      actor(id, shifted[id]),
    )!));

    world.resetEdits([], []);

    for (let id = 0; id < cells.length; id += 1) {
      expect(world.cellOf(id)).toEqual(cells[id]);
      expect(world.occupancy.get([...cells[id]])).toBe(id);
    }
    expect(world.occupancy.get([3, 0, 0])).toBeNull();
    expect(storageOf(world).currentSourceOverrides.size).toBe(0);
  });

  it("rejects duplicate batch destinations without partially moving either voxel", () => {
    const first = actor(0, [0, 0, 0]);
    const second = actor(1, [2, 0, 0]);
    const world = new VoxelChunkWorld(GRID, resolver, source([
      { id: 0, cell: [0, 0, 0] },
      { id: 1, cell: [2, 0, 0] },
    ]));
    const before = mesh(world, "0:0:0");

    expect(() => world.applyChanges([
      actorRenderChange(0, first, actor(0, [1, 0, 0]))!,
      actorRenderChange(1, second, actor(1, [1, 0, 0]))!,
    ])).toThrow("Voxel cell 1,0,0 is already owned by actor 0");

    expect(world.cellOf(0)).toEqual([0, 0, 0]);
    expect(world.cellOf(1)).toEqual([2, 0, 0]);
    expect(world.occupancy.get([0, 0, 0])).toBe(0);
    expect(world.occupancy.get([1, 0, 0])).toBeNull();
    expect(world.occupancy.get([2, 0, 0])).toBe(1);
    expect(world.actorCount).toBe(2);
    expect(world.correlationIsCurrent(before)).toBe(true);
  });

  it("does not register a new descriptor when destination validation fails", () => {
    const first = actor(0, [0, 0, 0]);
    const blocked = {
      ...actor(0, [1, 0, 0]),
      color: [10, 20, 30].map((channel) => Math.fround(channel / 255)) as [number, number, number],
    };
    const world = new VoxelChunkWorld(GRID, resolver, source([
      { id: 0, cell: [0, 0, 0] },
      { id: 1, cell: [1, 0, 0] },
    ]));
    const descriptorCount = world.descriptorCount;
    const descriptorKeys = storageOf(world).descriptorByKey.size;

    expect(() => world.applyChanges([actorRenderChange(0, first, blocked)!]))
      .toThrow("Voxel cell 1,0,0 is already owned by actor 1");

    expect(world.descriptorCount).toBe(descriptorCount);
    expect(storageOf(world).descriptorByKey.size).toBe(descriptorKeys);
    expect(world.cellOf(0)).toEqual([0, 0, 0]);
    expect(world.cellOf(1)).toEqual([1, 0, 0]);
    expect(world.actorCount).toBe(2);
  });

  it("validates every actor id before releasing any occupied cell", () => {
    const invalidId = 0x7fffffff;
    const original = actor(0, [0, 0, 0]);
    const world = new VoxelChunkWorld(GRID, resolver, source([{ id: 0, cell: [0, 0, 0] }]));
    const before = mesh(world, "0:0:0");

    expect(() => world.applyChanges([
      actorRenderChange(0, original, actor(0, [1, 0, 0]))!,
      actorRenderChange(invalidId, null, actor(invalidId, [2, 0, 0]))!,
    ])).toThrow(`Source editor id is too large: ${invalidId}`);

    expect(world.cellOf(0)).toEqual([0, 0, 0]);
    expect(world.cellOf(invalidId)).toBeNull();
    expect(world.occupancy.get([0, 0, 0])).toBe(0);
    expect(world.occupancy.get([1, 0, 0])).toBeNull();
    expect(world.occupancy.get([2, 0, 0])).toBeNull();
    expect(world.actorCount).toBe(1);
    expect(world.correlationIsCurrent(before)).toBe(true);
  });

  it("stores 660k source records in typed tables and resets only sparse deviations", () => {
    const count = 660_000;
    const width = 96;
    const height = 96;
    const grid = { x: width, y: height, z: 80 };
    const cube = { assetKey: "cube", materialKey: "cube" };
    const surfaceFor = vi.fn((itemId: number) => itemId === 1 ? cube : null);
    const largeResolver: VoxelSurfaceResolver = {
      surfaceFor,
      colorForActor: () => [255, 255, 255],
    };
    const world = new VoxelChunkWorld(grid, largeResolver, denseSource(count, width, height));
    const storage = storageOf(world);

    expect(storage.sourceCells).toBeInstanceOf(Int32Array);
    expect(storage.sourceDescriptorIds).toBeInstanceOf(Uint32Array);
    expect(storage.sourceCells.byteLength + storage.sourceDescriptorIds.byteLength).toBe(count * 16);
    expect(storage.sparseSourceById.size).toBe(0);
    expect(storage.currentSourceOverrides.size).toBe(0);
    expect(storage.addedById.size).toBe(0);
    expect([...storage.descriptorByKey.keys()].every((key) => typeof key === "number")).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(world, "sourceById")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(world, "currentById")).toBe(false);
    expect(world.actorCount).toBe(count);
    expect(surfaceFor).toHaveBeenCalledTimes(1);

    const movedId = count - 1;
    const original = ordinalCell(movedId, width, height);
    const moved = ordinalCell(count, width, height);
    const negativeCell = ordinalCell(count + 1, width, height);
    const sparseCell = ordinalCell(count + 2, width, height);
    const sparseId = count + 1000;
    world.applyChanges([
      actorRenderChange(movedId, actor(movedId, original), actor(movedId, moved))!,
      actorRenderChange(-1, null, actor(-1, negativeCell))!,
      actorRenderChange(sparseId, null, actor(sparseId, sparseCell))!,
    ]);

    expect(storage.currentSourceOverrides.size).toBe(1);
    expect(storage.addedById.size).toBe(2);
    expect(world.actorCount).toBe(count + 2);
    expect(world.cellOf(movedId)).toEqual(moved);
    expect(world.cellOf(-1)).toEqual(negativeCell);
    expect(world.cellOf(sparseId)).toEqual(sparseCell);

    world.resetEdits([], []);

    expect(storage.currentSourceOverrides.size).toBe(0);
    expect(storage.addedById.size).toBe(0);
    expect(world.actorCount).toBe(count);
    expect(world.cellOf(movedId)).toEqual(original);
    expect(world.cellOf(-1)).toBeNull();
    expect(world.cellOf(sparseId)).toBeNull();
    expect(world.occupancy.get(original)).toBe(movedId);
  });

  it("rejects an occupied destination without losing either current cell", () => {
    const first = actor(0, [0, 0, 0]);
    const moved = actor(0, [1, 0, 0]);
    const world = new VoxelChunkWorld(GRID, resolver, source([
      { id: 0, cell: [0, 0, 0] },
      { id: 1, cell: [1, 0, 0] },
    ]));

    expect(() => world.applyChanges([actorRenderChange(0, first, moved)!]))
      .toThrow("Voxel cell 1,0,0 is already owned by actor 1");
    expect(world.actorCount).toBe(2);
    expect(world.cellOf(0)).toEqual([0, 0, 0]);
    expect(world.cellOf(1)).toEqual([1, 0, 0]);
    expect(world.occupancy.get([0, 0, 0])).toBe(0);
    expect(world.occupancy.get([1, 0, 0])).toBe(1);
  });

  it("keeps an ineligible overlay out of the voxel grid", () => {
    const original = actor(2, [2, 2, 2]);
    const slope = actor(2, [2, 2, 2], 7);
    const world = new VoxelChunkWorld(GRID, resolver, source([{ id: 2, cell: [2, 2, 2] }]));

    world.applyChanges([actorRenderChange(2, original, slope)!]);

    expect(world.cellOf(2)).toBeNull();
    expect(world.actorCount).toBe(0);
  });

  it("merges equal render styles and keeps distinct dyes separate", () => {
    const world = new VoxelChunkWorld(GRID, resolver, source([
      { id: 1, cell: [0, 0, 0], color: [10, 20, 30] },
      { id: 2, cell: [1, 0, 0], color: [10, 20, 30] },
      { id: 3, cell: [2, 0, 0], color: [30, 20, 10] },
    ]));

    expect(world.descriptorCount).toBe(2);
    const result = mesh(world, "0:0:0");
    expect(result.geometries).toHaveLength(2);
    for (const geometry of result.geometries) expect(world.surfaceFor(geometry.mergeKey).assetKey).toBe("cube");
  });

  it("packs only descriptors referenced by one chunk and its halo", () => {
    const world = new VoxelChunkWorld({ x: 64, y: 16, z: 16 }, resolver, source([
      { id: 1, cell: [0, 0, 0], color: [10, 20, 30] },
      { id: 2, cell: [20, 0, 0], color: [20, 30, 40] },
      { id: 3, cell: [40, 0, 0], color: [30, 40, 50] },
    ]));

    const snapshot = world.meshJob("0:0:0")!.job.snapshot;

    expect(world.descriptorCount).toBe(3);
    expect(snapshot.halo).toBeInstanceOf(Uint16Array);
    expect(snapshot.descriptorOcclusion).toEqual(Uint8Array.of(0, 1));
    expect(snapshot.descriptorFaces).toHaveLength(12);
    expect(Math.max(...snapshot.halo)).toBe(1);
  });
});
