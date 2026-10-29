import type { Cell, CellBox } from "./cells";
import { forEachCell } from "./cells";
import type { NewActor } from "./actors";

export type AirWallOptimization = "standard" | "merge" | "planar";

export const AIR_WALL_MAX_SPAN = 255;

export function airWallSpanTooLarge(box: CellBox): boolean {
  return box.max.some((value, axis) => value - box.min[axis] + 1 > AIR_WALL_MAX_SPAN);
}

export interface AirWallPlacement {
  readonly itemId: number;
  readonly color: [number, number, number] | null;
  readonly params: readonly number[];
}

const AXES = [0, 1, 2] as const;
type Axis = 0 | 1 | 2;

function mode3ScaleAxis(collisionAxis: Axis): Axis {
  return ([1, 2, 0] as const)[collisionAxis];
}

function makePillar(
  placement: AirWallPlacement,
  collisionAxis: Axis,
  centre: [number, number, number],
  length: number,
): NewActor {
  const scale: [number, number, number] = [0, 0, 0];
  scale[mode3ScaleAxis(collisionAxis)] = length;
  const location: [number, number, number] = [...centre];
  return {
    itemId: placement.itemId,
    actorId: 0,
    color: placement.color,
    params: [...placement.params],
    transform: { mode: 3, location, scale },
  };
}

function addUnique(actors: NewActor[], seen: Set<string>, actor: NewActor): void {
  if (actor.transform.mode !== 3) {
    actors.push(actor);
    return;
  }
  const key = `${actor.transform.mode}|${actor.transform.location.join(",")}|${actor.transform.scale.join(",")}`;
  if (seen.has(key)) return;
  seen.add(key);
  actors.push(actor);
}

export function mapCollisionPillar(
  placement: AirWallPlacement,
  collisionAxis: Axis,
  centre: [number, number, number],
  length: number,
  removeBottom = false,
): NewActor[] {
  const actors: NewActor[] = [];
  const seen = new Set<string>();
  if (removeBottom && collisionAxis !== 2 && centre[2] === 0) return actors;
  if (!removeBottom && centre[2] === 0) {
    addUnique(actors, seen, makePillar(placement, collisionAxis, [...centre], length));
    return actors;
  }
  const scaleAxis = mode3ScaleAxis(collisionAxis);
  if (scaleAxis !== 2) {
    addUnique(actors, seen, makePillar(placement, collisionAxis, [...centre], length));
    return actors;
  }

  const collisionStart = centre[collisionAxis] - length * 50;
  const collisionEnd = centre[collisionAxis] + length * 50;
  let cursor = collisionStart;
  while (cursor < collisionEnd) {
    const maxLength = Math.floor(centre[2] / 50);
    if (maxLength < 1) return actors;
    const segmentLength = Math.min(maxLength, (collisionEnd - cursor) / 100);
    const segmentCentre = [...centre] as [number, number, number];
    segmentCentre[collisionAxis] = cursor + segmentLength * 50;
    segmentCentre[2] = centre[2] - segmentLength * 50;
    addUnique(actors, seen, makePillar(placement, collisionAxis, segmentCentre, segmentLength));
    cursor += segmentLength * 100;
  }
  return actors;
}

function addCollisionPillar(
  placement: AirWallPlacement,
  collisionAxis: Axis,
  centre: [number, number, number],
  length: number,
  actors: NewActor[],
  seen: Set<string>,
  removeBottom = false,
): void {
  for (const actor of mapCollisionPillar(placement, collisionAxis, centre, length, removeBottom)) {
    addUnique(actors, seen, actor);
  }
}

function boundarySamples(min: number, span: number, step = 0.5): number[] {
  return Array.from({ length: Math.round(span / step) + 1 }, (_, index) => min + index * step);
}

function boxSpan(box: CellBox): Cell {
  return box.max.map((value, axis) => value - box.min[axis] + 1) as Cell;
}

function boxEnd(box: CellBox, axis: Axis): number {
  return box.max[axis] + 1;
}

function boundaryLocation(value: number): number {
  return value * 100;
}

function cellCentreLocation(cell: Cell): [number, number, number] {
  return [cell[0] * 100, cell[1] * 100, cell[2] * 100];
}

function faceFill(
  box: CellBox,
  normal: Axis,
  normalValue: number,
  placement: AirWallPlacement,
  actors: NewActor[],
  seen: Set<string>,
  faces: AirWallFaces,
  includeEdges = true,
  spacing = 0.5,
  removeBottom = false,
  omitZCollision = false,
): void {
  const transverse = AXES.filter((axis) => axis !== normal) as [Axis, Axis];
  const span = boxSpan(box);
  const samples = transverse.map((axis) =>
    boundarySamples(box.min[axis], span[axis], spacing)
  ) as [number[], number[]];
  const firstSamples = includeEdges ? samples[0] : samples[0].slice(1, -1);
  const secondSamples = includeEdges ? samples[1] : samples[1].slice(1, -1);
  for (const b of secondSamples) {
    const centre: [number, number, number] = [0, 0, 0];
    centre[normal] = boundaryLocation(normalValue);
    centre[transverse[0]] = (box.min[transverse[0]] + span[transverse[0]] / 2) * 100;
    centre[transverse[1]] = boundaryLocation(b);
    const side = b === box.min[transverse[1]] ? 0 : b === boxEnd(box, transverse[1]) ? 1 : null;
    if (side === null || faces[transverse[1] * 2 + side]) {
      addCollisionPillar(placement, transverse[0], centre, span[transverse[0]], actors, seen, removeBottom);
    }
  }
  for (const a of firstSamples) {
    const centre: [number, number, number] = [0, 0, 0];
    centre[normal] = boundaryLocation(normalValue);
    centre[transverse[0]] = boundaryLocation(a);
    centre[transverse[1]] = (box.min[transverse[1]] + span[transverse[1]] / 2) * 100;
    const side = a === box.min[transverse[0]] ? 0 : a === boxEnd(box, transverse[0]) ? 1 : null;
    if ((!omitZCollision || transverse[1] !== 2) && (side === null || faces[transverse[0] * 2 + side])) {
      addCollisionPillar(placement, transverse[1], centre, span[transverse[1]], actors, seen, removeBottom);
    }
  }
}

function edgeFrame(
  box: CellBox,
  placement: AirWallPlacement,
  actors: NewActor[],
  seen: Set<string>,
  omitZCollision = false,
): void {
  const span = boxSpan(box);
  for (const axis of AXES) {
    const transverse = AXES.filter((candidate) => candidate !== axis) as [Axis, Axis];
    for (const a of [box.min[transverse[0]], boxEnd(box, transverse[0])]) {
      for (const b of [box.min[transverse[1]], boxEnd(box, transverse[1])]) {
        const centre: [number, number, number] = [0, 0, 0];
        centre[axis] = (box.min[axis] + span[axis] / 2) * 100;
        centre[transverse[0]] = boundaryLocation(a);
        centre[transverse[1]] = boundaryLocation(b);
        if (!omitZCollision || axis !== 2) {
          addCollisionPillar(placement, axis, centre, span[axis], actors, seen, true);
        }
      }
    }
  }
}

function planarPillars(box: CellBox, placement: AirWallPlacement): NewActor[] {
  const span = boxSpan(box);
  const normal = AXES.find((axis) => span[axis] === 1) as Axis | undefined;
  if (normal === undefined) return volumePillars(box, placement, ALL_FACES);
  const actors: NewActor[] = [];
  const seen = new Set<string>();
  faceFill(box, normal, box.min[normal], placement, actors, seen, ALL_FACES);
  return actors;
}

export type AirWallFaces = readonly [boolean, boolean, boolean, boolean, boolean, boolean];

const ALL_FACES: AirWallFaces = [true, true, true, true, true, true];

function volumePillars(box: CellBox, placement: AirWallPlacement, faces: AirWallFaces): NewActor[] {
  const actors: NewActor[] = [];
  const seen = new Set<string>();
  for (const [index, axis, side] of [
    [0, 0, 0], [1, 0, 1], [2, 1, 0], [3, 1, 1], [4, 2, 0], [5, 2, 1],
  ] as const) {
    if (!faces[index] || (index === 4 && box.min[2] === 0)) continue;
    const normal: Axis = axis;
    const isTop = index === 5;
    faceFill(
      box,
      normal,
      side === 0 ? box.min[normal] : boxEnd(box, normal),
      placement,
      actors,
      seen,
      faces,
      true,
      normal === 2 ? (isTop ? 0.25 : 1) : 0.5,
      !isTop,
      normal !== 2,
    );
  }
  return actors;
}

export function planAirWall(
  box: CellBox,
  placement: AirWallPlacement,
  optimization: AirWallOptimization = "merge",
  faces: AirWallFaces = ALL_FACES,
): NewActor[] {
  if (airWallSpanTooLarge(box)) return [];
  if (optimization === "planar") return planarPillars(box, placement);
  if (optimization === "merge") return volumePillars(box, placement, faces);
  const actors: NewActor[] = [];
  const seen = new Set<string>();
  forEachCell(box, (cell) => {
    for (const collisionAxis of AXES) {
      addUnique(actors, seen, makePillar(placement, collisionAxis, cellCentreLocation(cell), 1));
    }
  });
  return actors;
}
