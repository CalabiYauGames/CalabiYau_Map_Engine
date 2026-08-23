// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  findModelOptimizationRemovalIds,
  findOverlapGroups,
  findOverlapRemovalIds,
  parseItemIdList,
  type OptimizationScopeActor,
} from "../tools/mapOptimization";
import type { Cell } from "../editor/cells";

function block(id: number, cell: Cell, itemId = 1, rotationIndex = 0): OptimizationScopeActor {
  return { id, itemId, transform: { mode: 1, cell, rotationIndex } };
}

function free(
  id: number,
  location: [number, number, number],
  scale: [number, number, number] = [1, 1, 1],
  rotation: [number, number, number] = [0, 0, 0],
  itemId = 1,
): OptimizationScopeActor {
  return { id, itemId, transform: { mode: 2, location, scale, rotation } };
}

function integerScale(
  id: number,
  location: [number, number, number],
  scale: [number, number, number] = [1, 1, 1],
  itemId = 1,
): OptimizationScopeActor {
  return { id, itemId, transform: { mode: 3, location, scale } };
}

describe("optimization ItemID lists", () => {
  it("accepts common separators and returns unique sorted uint16 IDs", () => {
    expect(parseItemIdList("3, 1 3;2\uFF0C4\uFF1B65535 | 0002")).toEqual([1, 2, 3, 4, 65535]);
  });

  it("ignores empty and malformed or out-of-range entries", () => {
    expect(parseItemIdList(" \n\t ")).toEqual([]);
    expect(parseItemIdList("-1 1.5 abc 65536 Infinity")).toEqual([]);
  });
});

describe("overlap detection", () => {
  const actors: OptimizationScopeActor[] = [
    block(8, [1, 2, 3], 10, 0),
    block(2, [1, 2, 3], 11, 3),
    block(20, [9, 9, 9], 10),
    free(7, [149, 150, 0], [1, 2, 1], [0, 45, 0], 10),
    free(5, [149, 150, 0], [1, 2, 1], [0, 45, 0], 12),
    free(6, [151, 150, 0], [1, 2, 1], [0, 45, 0], 12),
    free(9, [149, 150, 0], [1, 2.001, 1], [0, 45, 0], 12),
    free(10, [149, 150, 0], [1, 2, 1], [0, 45.001, 0], 12),
    integerScale(14, [500, 600, 700], [2, 3, 4], 10),
    integerScale(13, [500, 600, 700], [2, 3, 4], 11),
    integerScale(15, [500, 600, 700], [2, 3, 5], 11),
    block(30, [4, 4, 4], 999),
    block(31, [4, 4, 4], 999),
  ];

  it("groups compact cubes by cell regardless of quarter-turn", () => {
    const groups = findOverlapGroups(actors, { mode: "exclude", itemIds: [] });
    const compact = groups.find((group) => group.mode === 1);
    expect(compact).toMatchObject({ mode: 1, cell: [1, 2, 3] });
    expect(compact?.actors.map((actor) => actor.id)).toEqual([2, 8]);
  });

  it("requires every persisted free-transform field to match exactly", () => {
    const groups = findOverlapGroups(actors, { mode: "exclude", itemIds: [] });
    const freeGroup = groups.find((group) => group.mode === 2);
    expect(freeGroup?.actors.map((actor) => actor.id)).toEqual([5, 7]);
    expect(freeGroup).toMatchObject({ position: [149, 150, 0] });
    expect(groups.filter((group) => group.mode === 2)).toHaveLength(1);
  });

  it("matches mode 3 only at an identical location and scale", () => {
    const groups = findOverlapGroups(actors, { mode: "exclude", itemIds: [] });
    const scaled = groups.find((group) => group.mode === 3);
    expect(scaled?.actors.map((actor) => actor.id)).toEqual([13, 14]);
  });

  it("applies only and exclude lists before finding duplicate groups", () => {
    expect(findOverlapGroups(actors, { mode: "only", itemIds: [] })).toEqual([]);
    expect(findOverlapGroups(actors, { mode: "only", itemIds: [10] })).toEqual([]);
    expect(findOverlapGroups(actors, { mode: "exclude", itemIds: [11, 12] })).toEqual([]);
    expect(findOverlapGroups(actors, { mode: "only", itemIds: [10, 11] }).map((group) => group.mode)).toEqual([1, 3]);
  });

  it("always excludes hidden settings actors and returns deterministic order", () => {
    const forward = findOverlapGroups(actors, { mode: "exclude", itemIds: [] });
    const reverse = findOverlapGroups([...actors].reverse(), { mode: "exclude", itemIds: [] });
    const summary = (groups: typeof forward) => groups.map((group) => ({
      key: group.key,
      ids: group.actors.map((actor) => actor.id),
    }));
    expect(summary(reverse)).toEqual(summary(forward));
    expect(forward.flatMap((group) => group.actors).some((actor) => actor.itemId === 999)).toBe(false);
  });

  it("forces linked actors to stay while removing ordinary actors in the same overlap group", () => {
    const groups = findOverlapGroups([
      block(1, [6, 6, 6], 10),
      block(2, [6, 6, 6], 11),
      block(3, [6, 6, 6], 12),
    ], { mode: "exclude", itemIds: [] });
    const keepOrdinary = new Map([[groups[0].key, 1]]);

    expect(findOverlapRemovalIds(groups, keepOrdinary, new Set([2]))).toEqual([1, 3]);
    expect(findOverlapRemovalIds(groups, keepOrdinary, new Set([1, 2, 3]))).toEqual([]);
    expect(findOverlapRemovalIds(groups, new Map([[groups[0].key, 3]]))).toEqual([1, 2]);
  });
});

describe("model hollowing", () => {
  it("removes all actors in a cell surrounded on six faces", () => {
    const actors: OptimizationScopeActor[] = [];
    let nextId = 1;
    let centreId = 0;
    for (let x = 0; x < 3; x += 1) {
      for (let y = 0; y < 3; y += 1) {
        for (let z = 0; z < 3; z += 1) {
          const id = nextId++;
          if (x === 1 && y === 1 && z === 1) centreId = id;
          actors.push(block(id, [x, y, z]));
        }
      }
    }
    actors.push(block(100, [1, 1, 1], 2, 3));
    expect(findModelOptimizationRemovalIds(actors, "hollow")).toEqual([centreId, 100]);
  });

  it("does not count free transforms or hidden settings as neighbouring cubes", () => {
    const actors = [
      block(1, [0, 0, 0]),
      block(2, [-1, 0, 0]),
      block(3, [1, 0, 0]),
      block(4, [0, -1, 0]),
      block(5, [0, 1, 0]),
      block(6, [0, 0, -1]),
      block(7, [0, 0, 1], 999),
      free(8, [50, 50, 100]),
    ];
    expect(findModelOptimizationRemovalIds(actors, "hollow")).toEqual([]);
  });

  it("does not treat gameplay actors with mode 1 persistence as model cubes", () => {
    const { actors } = cube(3);
    const centre = actors.findIndex((actor) => (
      actor.transform.mode === 1 && actor.transform.cell.every((axis) => axis === 1)
    ));
    actors[centre] = block(actors[centre].id, [1, 1, 1], 140);

    expect(findModelOptimizationRemovalIds(actors, "hollow")).toEqual([]);
    expect(findModelOptimizationRemovalIds(actors, "shell")).toEqual([]);
  });

  it("keeps empty and sparse boundary models unchanged", () => {
    expect(findModelOptimizationRemovalIds([], "hollow")).toEqual([]);
    expect(findModelOptimizationRemovalIds([
      block(2, [-10, 0, 4]),
      block(1, [1_000_000, 1_000_000, 1_000_000]),
    ], "hollow")).toEqual([]);
  });
});

function cube(size: number, carved: ReadonlySet<string> = new Set()): {
  actors: OptimizationScopeActor[];
  idAt: Map<string, number>;
} {
  const actors: OptimizationScopeActor[] = [];
  const idAt = new Map<string, number>();
  let id = 1;
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y < size; y += 1) {
      for (let z = 0; z < size; z += 1) {
        const key = `${x},${y},${z}`;
        if (carved.has(key)) continue;
        idAt.set(key, id);
        actors.push(block(id, [x, y, z]));
        id += 1;
      }
    }
  }
  return { actors, idAt };
}

describe("model shelling", () => {
  it("keeps one exterior layer of a solid model and removes duplicate interior actors", () => {
    const { actors, idAt } = cube(4);
    const expected: number[] = [];
    for (let x = 1; x <= 2; x += 1) {
      for (let y = 1; y <= 2; y += 1) {
        for (let z = 1; z <= 2; z += 1) expected.push(idAt.get(`${x},${y},${z}`)!);
      }
    }
    actors.push(block(1_000, [2, 2, 2], 4, 2));
    expected.push(1_000);
    expect(findModelOptimizationRemovalIds(actors, "shell")).toEqual(expected.sort((a, b) => a - b));
  });

  it("removes enclosed cavity surfaces as well as solid interior cells", () => {
    const cavity = new Set<string>();
    for (let x = 2; x <= 4; x += 1) {
      for (let y = 2; y <= 4; y += 1) {
        for (let z = 2; z <= 4; z += 1) cavity.add(`${x},${y},${z}`);
      }
    }
    const { actors, idAt } = cube(7, cavity);
    const expected: number[] = [];
    for (const [key, id] of idAt) {
      const cell = key.split(",").map(Number);
      if (cell.every((axis) => axis > 0 && axis < 6)) expected.push(id);
    }
    expect(findModelOptimizationRemovalIds(actors, "shell")).toEqual(expected.sort((a, b) => a - b));
  });

  it("follows a turning air passage back to the exterior", () => {
    const passage = new Set<string>();
    for (let x = 0; x <= 3; x += 1) passage.add(`${x},3,3`);
    for (let y = 3; y <= 5; y += 1) passage.add(`3,${y},3`);
    const { actors, idAt } = cube(7, passage);
    const passageWallId = idAt.get("4,5,3")!;
    const sealedInteriorId = idAt.get("4,4,4")!;
    const removed = findModelOptimizationRemovalIds(actors, "shell");
    expect(removed).not.toContain(passageWallId);
    expect(removed).toContain(sealedInteriorId);
  });

  it("short-circuits sparse actors across a very large bounding box", () => {
    expect(findModelOptimizationRemovalIds([
      block(3, [0, 0, 0]),
      block(2, [1_000_000, 1_000_000, 1_000_000]),
      block(1, [-1_000_000, 500_000, -500_000]),
      block(4, [10, 10, 10], 999),
      integerScale(5, [50, 50, 0]),
    ], "shell")).toEqual([]);
  });
});
