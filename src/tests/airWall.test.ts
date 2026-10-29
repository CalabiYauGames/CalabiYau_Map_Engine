import { describe, expect, it } from "vitest";
import { AIR_WALL_MAX_SPAN, airWallSpanTooLarge, mapCollisionPillar, planAirWall } from "../editor/airWall";
import type { CellBox } from "../editor/cells";
import { ueLocationToScene } from "../editor/transform";

const placement = { itemId: 63, color: null, params: [] };

function transforms(actors: ReturnType<typeof planAirWall>) {
  return actors.map((actor) => {
    if (actor.transform.mode !== 3) throw new Error("expected mode 3 actor");
    return actor.transform;
  });
}

function locations(actors: ReturnType<typeof planAirWall>): number[][] {
  return transforms(actors).map((transform) => transform.location);
}

function box(size: [number, number, number]): CellBox {
  return { min: [0, 0, 0], max: size.map((value) => value - 1) as [number, number, number] };
}

describe("air wall planning", () => {
  it("rejects regions longer than the mode-3 scale limit", () => {
    const atLimit = { min: [0, 0, 0], max: [AIR_WALL_MAX_SPAN - 1, 0, 0] } as CellBox;
    const overLimit = { min: [0, 0, 0], max: [AIR_WALL_MAX_SPAN, 0, 0] } as CellBox;
    expect(airWallSpanTooLarge(atLimit)).toBe(false);
    expect(airWallSpanTooLarge(overLimit)).toBe(true);
    expect(planAirWall(overLimit, placement, "merge")).toHaveLength(0);
  });

  it("creates three unit-scale glass actors in standard mode", () => {
    const actors = planAirWall(box([1, 1, 1]), placement, "standard");
    expect(actors).toHaveLength(3);
    expect(actors.map((actor) => actor.transform)).toEqual([
      { mode: 3, location: [0, 0, 0], scale: [0, 1, 0] },
      { mode: 3, location: [0, 0, 0], scale: [0, 0, 1] },
      { mode: 3, location: [0, 0, 0], scale: [1, 0, 0] },
    ]);
  });

  it("places boundary and half-cell samples across a four-cell face", () => {
    const actors = planAirWall(box([5, 1, 1]), placement, "planar");
    expect(actors).toHaveLength(14);
    expect(actors.every((actor) => actor.transform.mode === 3 && actor.transform.scale.filter((value) => value !== 0).length === 1)).toBe(true);
    expect(locations(actors).map((location) => location[0])).toContain(500);
  });

  it("omits bottom-facing pillars and doubles top-face density", () => {
    const actors = transforms(planAirWall(box([2, 2, 2]), placement, "merge"));
    const bottomFace = actors.filter((transform) =>
      transform.location[2] === 0 && (transform.scale[1] > 0 || transform.scale[2] > 0)
    );
    expect(bottomFace.length).toBeGreaterThan(0);
    expect(actors.some((transform) => transform.location[2] === 0 && transform.scale[0] > 0)).toBe(false);

    const topFace = actors.filter((transform) => transform.location[2] === 200);
    expect(topFace.some((transform) => transform.location.includes(25))).toBe(true);
    expect(topFace.some((transform) => transform.location.includes(175))).toBe(true);
  });

  it("fills the bottom face with one-cell spaced X/Y collision pillars above ground", () => {
    const selected = { min: [0, 0, 1], max: [2, 2, 2] } as CellBox;
    const actors = transforms(planAirWall(selected, placement, "merge"));
    expect(actors.some((transform) =>
      transform.scale[1] === 3 && transform.location[0] === 150 && transform.location[2] === 100
    )).toBe(true);
    expect(actors.some((transform) =>
      transform.scale[2] === 3 && transform.location[1] === 150 && transform.location[2] === 100
    )).toBe(true);
  });

  it("omits the bottom grid when the selection rests on ground level", () => {
    const ground = transforms(planAirWall(box([3, 3, 2]), placement, "merge"));
    const elevated = transforms(planAirWall({ min: [0, 0, 1], max: [2, 2, 2] }, placement, "merge"));
    expect(elevated.length).toBeGreaterThan(ground.length);
  });

  it("uses half-cell spaced normal pillars for a planar region", () => {
    const actors = planAirWall(box([3, 2, 1]), placement, "planar");
    expect(actors).toHaveLength(12);
    expect(actors.every((actor) => actor.transform.mode === 3 && actor.transform.scale.filter((value) => value !== 0).length === 1)).toBe(true);
    expect(actors.some((actor) => actor.transform.mode === 3 && actor.transform.scale[0] > 0)).toBe(false);
    expect(actors.some((actor) => actor.transform.mode === 3 && actor.transform.scale[1] > 0)).toBe(true);
    expect(actors.some((actor) => actor.transform.mode === 3 && actor.transform.scale[2] > 0)).toBe(true);
  });

  it("does not retain edge pillars belonging to a disabled boundary face", () => {
    const actors = transforms(planAirWall(box([2, 2, 2]), placement, "merge", [false, true, true, true, true, true]));
    expect(actors.every((transform) => transform.location[0] !== 0)).toBe(true);
  });

  it("only generates enabled merge faces", () => {
    const actors = transforms(planAirWall(box([2, 2, 2]), placement, "merge", [true, false, false, false, false, false]));
    expect(actors.length).toBeGreaterThan(0);
    expect(transforms(planAirWall(box([2, 2, 2]), placement, "merge", [false, false, false, false, false, false]))).toHaveLength(0);
  });

  it("forces the ground-facing face off at Z=0", () => {
    const actors = transforms(planAirWall(box([2, 2, 2]), placement, "merge", [false, false, false, false, true, false]));
    expect(actors).toHaveLength(0);
  });

  it("encodes collision axes as the game's glass scale mapping", () => {
    const scales = transforms(planAirWall(box([1, 1, 1]), placement, "standard")).map((transform) => transform.scale);
    expect(scales).toEqual(expect.arrayContaining([
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 0],
    ]));
  });

  it("splits Y collision pillars to keep Z-scale origins in bounds and centers at Z=100", () => {
    const expected = [
      [[1], [50]],
      [[2], [0]],
      [[2, 1], [0, 50]],
      [[2, 2], [0, 0]],
    ];
    for (let length = 1; length <= 4; length += 1) {
      const actors = transforms(mapCollisionPillar(placement, 1, [0, length * 50, 100], length, true));
      expect(actors.map((transform) => transform.scale[2])).toEqual(expected[length - 1][0]);
      expect(actors.map((transform) => transform.location[2])).toEqual(expected[length - 1][1]);
      expect(actors.every((transform) => transform.location[2] >= 0)).toBe(true);
      expect(actors.every((transform) => transform.location[2] + transform.scale[2] * 50 === 100)).toBe(true);
    }
  });

  it("offsets one-cell Y collision pillars by -50 on the top face", () => {
    const actors = transforms(mapCollisionPillar(placement, 1, [0, 50, 200], 1, true));
    expect(actors).toHaveLength(1);
    expect(actors[0].scale).toEqual([0, 0, 1]);
    expect(actors[0].location[2]).toBe(150);
  });

  it("omits Z-axis collision pillars from side faces and vertical edges", () => {
    const actors = transforms(planAirWall(box([2, 3, 3]), placement, "merge"));
    expect(actors.some((transform) => transform.scale[0] > 0)).toBe(false);
  });

  it("creates length-three pillars for a two-by-three-by-three selection", () => {
    const actors = planAirWall(box([2, 3, 3]), placement, "merge");
    const modeThree = actors.flatMap((actor) => actor.transform.mode === 3 ? [actor.transform] : []);
    const lengthThree = modeThree.filter((transform) => transform.scale.includes(3));
    expect(lengthThree.length).toBeGreaterThanOrEqual(8);
    expect(lengthThree.some((transform) => transform.scale[0] === 3)).toBe(false);
    expect(lengthThree.some((transform) => transform.scale[1] === 3)).toBe(false);
    expect(lengthThree.some((transform) => transform.scale[2] === 3)).toBe(true);
  });

  it("keeps each merged pillar's collision bounds inside the selection", () => {
    const size: [number, number, number] = [2, 3, 3];
    const selected = box(size);
    const actors = transforms(planAirWall(selected, placement, "merge"));
    for (const transform of actors) {
      const axis = transform.scale.findIndex((value) => value !== 0);
      expect(axis).not.toBe(-1);
      const collisionAxis = (axis + 2) % 3;
      const sceneAxis = collisionAxis === 0 ? 0 : collisionAxis === 1 ? 2 : 1;
      const center = ueLocationToScene(transform.location)[sceneAxis];
      const length = transform.scale[axis];
      const bounds = [center - length / 2, center + length / 2].sort((a, b) => a - b);
      const lower = sceneAxis === 1 ? 0 : -size[sceneAxis];
      const upper = sceneAxis === 1 ? size[sceneAxis] : 0;
      expect(bounds[0]).toBeGreaterThanOrEqual(lower - 1e-6);
      expect(bounds[1]).toBeLessThanOrEqual(upper + 1e-6);
    }
  });
});
