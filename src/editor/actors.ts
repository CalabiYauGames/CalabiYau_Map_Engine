/**
 * One actor, as something a user can move, repaint and undo.
 *
 * The editor authors in Unreal's terms -- grid cells, degrees, centimetres --
 * rather than the scene's, for two reasons. The file stores Unreal's values, so
 * authoring in them means a save re-encodes exactly what the user saw; and a
 * quarter turn stays a quarter turn instead of becoming a quaternion that has
 * to survive a round trip to be recognised as one.
 *
 * Actors are identified by a single number: a source actor by its own index in
 * the file's actor array, an actor the user added by a negative counter. That
 * keeps a selection, an undo entry and a raycast hit all talking about the same
 * thing without a second lookup table.
 */

import type { ActorRecord } from "../api/contracts";
import type { ActorEditSpec, ActorSpec, TransformSpec } from "../data/compileInWorker";
import type { MapGrid } from "../data/mapGrid";
import {
  cellFromLocation,
  cellLocation,
  cellOrigin,
  clampCell,
  isCellAligned,
  withinGrid,
  type Cell,
} from "./cells";
import {
  COMPACT_ROTATIONS,
  compactRotationIndex,
  multiplyQuaternions,
  normalizeAngle,
  quaternionToUeRotation,
  rotateVector,
  sceneToUeLocation,
  signedAngle,
  snapLocation,
  swapScaleAxes,
  ueLocationToScene,
  ueRotationToQuaternion,
  type Quaternion,
  type Vector3,
} from "./transform";

export type EditorTransform =
  | { mode: 1; cell: Cell; rotationIndex: number }
  | { mode: 2; location: Vector3; scale: Vector3; rotation: Vector3 };

/** White is the neutral dye multiplier: it reveals the item's own material. */
export const DEFAULT_DYE_COLOR = [255, 255, 255] as const;

/** Null is also neutral: it means this actor has no player-authored dye. */
export function isDefaultDyeColor(color: readonly number[] | null): boolean {
  return color === null || (
    color[0] === DEFAULT_DYE_COLOR[0]
    && color[1] === DEFAULT_DYE_COLOR[1]
    && color[2] === DEFAULT_DYE_COLOR[2]
  );
}

export interface EditorActor {
  /** Source record index when >= 0; a session-local counter when negative. */
  id: number;
  itemId: number;
  actorId: number;
  transform: EditorTransform;
  /**
   * Linear dye quantised to bytes, or null for an actor nobody has dyed.
   *
   * Null is the state of every item the build menu will not dye, and of a
   * record whose parameters do not read as a colour. It means "leave the dye
   * alone", never "write no dye" -- the game stores white for those and reads
   * it back regardless, so a record without one does not load.
   */
  color: [number, number, number] | null;
  /**
   * The gameplay values the record carries after the dye, in the order the
   * item's `CustomProperty` lists them.
   *
   * Empty for the 134 items that expose none, which is most of a map. Held per
   * actor rather than looked up per item because it is per actor: two 可摧毁方块
   * in one map can have different 血量, and that is the point of the panel.
   */
  params: number[];
}

/** An actor that has not been given an id yet: what a placement is made of. */
export type NewActor = Omit<EditorActor, "id">;

export function isAddedId(id: number): boolean {
  return id < 0;
}

/* -------------------------------------------------------------------------- *
 * Reading an actor out of a compiled scene.
 * -------------------------------------------------------------------------- */

function colorBytes(record: ActorRecord): [number, number, number] | null {
  if (!record.hasColor) return null;
  return [
    Math.round(record.color[0] * 255),
    Math.round(record.color[1] * 255),
    Math.round(record.color[2] * 255),
  ];
}

/**
 * Recover the authoring form of an actor the compiler has already placed.
 *
 * Mode 3 comes back as mode 2: its byte scale is a subset of what mode 2
 * expresses, so nothing is lost visually, and a mode 3 record the user never
 * touches is copied byte for byte at save time regardless -- the editor's view
 * of it only has to be *equal* to the file's, not identical in encoding.
 */
export function actorFromRecord(record: ActorRecord, params: readonly number[] = []): EditorActor {
  const rotation = quaternionToUeRotation(record.quaternion as Quaternion);
  const location = sceneToUeLocation(record.position);
  const base = {
    id: record.recordIndex,
    itemId: record.itemId,
    actorId: record.actorId,
    color: colorBytes(record),
    params: [...params],
  };
  if (record.transformMode === 1) {
    return { ...base, transform: { mode: 1, cell: cellFromLocation(location), rotationIndex: compactRotationIndex(rotation) ?? 0 } };
  }
  return { ...base, transform: { mode: 2, location, scale: swapScaleAxes(record.scale), rotation } };
}

/* -------------------------------------------------------------------------- *
 * Placing one in the scene.
 * -------------------------------------------------------------------------- */

export interface ScenePlacement {
  position: Vector3;
  quaternion: Quaternion;
  scale: Vector3;
}

export function scenePlacement(transform: EditorTransform): ScenePlacement {
  if (transform.mode === 1) {
    return {
      position: cellOrigin(transform.cell),
      quaternion: ueRotationToQuaternion(COMPACT_ROTATIONS[transform.rotationIndex & 3]),
      scale: [1, 1, 1],
    };
  }
  return {
    position: ueLocationToScene(transform.location),
    quaternion: ueRotationToQuaternion(transform.rotation),
    scale: swapScaleAxes(transform.scale),
  };
}

/* -------------------------------------------------------------------------- *
 * Moving one around.
 * -------------------------------------------------------------------------- */

/** The cell an actor sits in, whichever transform it uses. */
export function actorCell(transform: EditorTransform): Cell {
  return transform.mode === 1 ? transform.cell : cellFromLocation(transform.location);
}

export function actorRotation(transform: EditorTransform): Vector3 {
  return transform.mode === 1 ? [...COMPACT_ROTATIONS[transform.rotationIndex & 3]] : [...transform.rotation];
}

/** Where an actor sits in Unreal centimetres, whichever transform it uses. */
export function actorLocation(transform: EditorTransform): Vector3 {
  return transform.mode === 1 ? cellLocation(transform.cell) : [...transform.location];
}

export function actorScale(transform: EditorTransform): Vector3 {
  return transform.mode === 1 ? [1, 1, 1] : [...transform.scale];
}

/**
 * Collapse a free transform back to the compact one where it fits.
 *
 * Worth doing on every edit rather than only at save: 38 bytes against 67 is
 * most of a map's size, and the compact record is what the game itself writes
 * for a plain placed block, so a map built here stays shaped like a map built
 * in the game.
 */
export function normalizeTransform(transform: EditorTransform): EditorTransform {
  if (transform.mode === 1) return transform;
  const { location, scale, rotation } = transform;
  if (scale[0] !== 1 || scale[1] !== 1 || scale[2] !== 1) return transform;
  const rotationIndex = compactRotationIndex(rotation);
  if (rotationIndex === null || !isCellAligned(location)) return transform;
  const cell = cellFromLocation(location);
  return cell.every((axis) => axis >= 0 && axis <= 0xffff) ? { mode: 1, cell, rotationIndex } : transform;
}

/** The free form of a transform, so scale and free rotation have somewhere to go. */
export function promoteTransform(transform: EditorTransform): Extract<EditorTransform, { mode: 2 }> {
  if (transform.mode === 2) return transform;
  return {
    mode: 2,
    location: cellLocation(transform.cell),
    scale: [1, 1, 1],
    rotation: [...COMPACT_ROTATIONS[transform.rotationIndex & 3]],
  };
}

export function translateTransform(transform: EditorTransform, delta: Cell): EditorTransform {
  if (transform.mode === 1) {
    return { mode: 1, cell: [transform.cell[0] + delta[0], transform.cell[1] + delta[1], transform.cell[2] + delta[2]], rotationIndex: transform.rotationIndex };
  }
  return {
    ...transform,
    location: [transform.location[0] + delta[0] * 100, transform.location[1] + delta[1] * 100, transform.location[2] + delta[2] * 100],
  };
}

export function moveTransformTo(transform: EditorTransform, cell: Cell): EditorTransform {
  return translateTransform(transform, [
    cell[0] - actorCell(transform)[0],
    cell[1] - actorCell(transform)[1],
    cell[2] - actorCell(transform)[2],
  ]);
}

/**
 * Turn an actor a quarter at a time, about a pivot cell.
 *
 * Unreal's yaw runs from +X towards +Y, so one step sends an offset `(dx, dy)`
 * to `(-dy, dx)` -- the same sign convention the compact rotation table uses,
 * which is what keeps a rotated group's blocks facing the way the group turned.
 * A single actor is its own pivot, so it spins in place.
 */
export function rotateTransform(transform: EditorTransform, quarterTurns: number, pivot: Cell): EditorTransform {
  const steps = ((quarterTurns % 4) + 4) % 4;
  if (steps === 0) return transform;
  const cell = actorCell(transform);
  let [dx, dy] = [cell[0] - pivot[0], cell[1] - pivot[1]];
  for (let step = 0; step < steps; step += 1) [dx, dy] = [-dy, dx];
  const moved = moveTransformTo(transform, [pivot[0] + dx, pivot[1] + dy, cell[2]]);
  if (moved.mode === 1) return { ...moved, rotationIndex: (moved.rotationIndex + steps) & 3 };
  const rotation = moved.rotation;
  return normalizeTransform({ ...moved, rotation: [rotation[0], normalizeAngle(rotation[1] + steps * 90), rotation[2]] });
}

export function withScale(transform: EditorTransform, scale: Vector3): EditorTransform {
  return normalizeTransform({ ...promoteTransform(transform), scale });
}

export function withRotation(transform: EditorTransform, rotation: Vector3): EditorTransform {
  return normalizeTransform({
    ...promoteTransform(transform),
    rotation: [signedAngle(rotation[0]), normalizeAngle(rotation[1]), signedAngle(rotation[2])],
  });
}

/* -------------------------------------------------------------------------- *
 * The transformer: free moves, turns and scales about a pivot.
 *
 * `translateTransform` and `rotateTransform` above are the grid's versions of
 * these -- whole cells and quarter turns, which is what the arrow keys and R
 * produce and what keeps a block in a compact record. These three are what a
 * dragged handle produces instead: any distance, any angle, any factor. Each
 * promotes to the free transform to do its work and hands the result to
 * `normalizeTransform`, so a block nudged off the grid and back onto it goes
 * back to being a 38-byte record rather than staying a 67-byte one for ever.
 * -------------------------------------------------------------------------- */

/** Shift by an Unreal centimetre delta, off the grid if it has to. */
export function offsetTransform(transform: EditorTransform, delta: Vector3): EditorTransform {
  if (delta.every((axis) => axis === 0)) return transform;
  const free = promoteTransform(transform);
  return normalizeTransform({
    ...free,
    location: snapLocation([
      free.location[0] + delta[0],
      free.location[1] + delta[1],
      free.location[2] + delta[2],
    ]),
  });
}

/**
 * Turn an actor by an arbitrary rotation about a pivot.
 *
 * The turn is a *scene-space quaternion* while the pivot is in Unreal
 * centimetres, and that mixture is deliberate rather than sloppy: the angle
 * comes from a pointer dragged round a ring in the viewport, and reducing it to
 * an `FRotator` before composing it would throw away precision at exactly the
 * step that needs it -- two rotators cannot be added, so the composition has to
 * happen as quaternions anyway. This module is already the bilingual one;
 * `actorFromRecord` reads a scene quaternion and `scenePlacement` writes one.
 */
export function spinTransform(transform: EditorTransform, spin: Quaternion, pivot: Vector3): EditorTransform {
  const free = promoteTransform(transform);
  // `ueLocationToScene` is a pure basis change with no offset, so it carries a
  // difference of two locations as faithfully as it carries a point.
  const offset = ueLocationToScene([
    free.location[0] - pivot[0],
    free.location[1] - pivot[1],
    free.location[2] - pivot[2],
  ]);
  const moved = sceneToUeLocation(rotateVector(spin, offset));
  return normalizeTransform({
    ...free,
    location: snapLocation([pivot[0] + moved[0], pivot[1] + moved[1], pivot[2] + moved[2]]),
    rotation: quaternionToUeRotation(multiplyQuaternions(spin, ueRotationToQuaternion(free.rotation))),
  });
}

/**
 * Scale an actor, and its distance from a pivot, by a factor per Unreal axis.
 *
 * The offset from the pivot scales along the world axes while the actor's own
 * scale multiplies along its local ones. For the axis-aligned blocks that make
 * up almost every map those are the same thing; for one already turned off a
 * quarter turn a world-space scale is not expressible as a local one at all,
 * and multiplying the local scale is what every editor does about it.
 *
 * A factor of zero is allowed through: a flattened block is a thing a builder
 * can legitimately ask for, and the file has somewhere to put it.
 */
export function scaleTransformAbout(transform: EditorTransform, factor: Vector3, pivot: Vector3): EditorTransform {
  const free = promoteTransform(transform);
  const axes = [0, 1, 2] as const;
  return normalizeTransform({
    ...free,
    location: snapLocation(axes.map((axis) => pivot[axis] + (free.location[axis] - pivot[axis]) * factor[axis]) as Vector3),
    scale: axes.map((axis) => free.scale[axis] * factor[axis]) as Vector3,
  });
}

/** Where a group turns and scales about, in Unreal centimetres. */
export function transformPivot(transforms: readonly EditorTransform[]): Vector3 | null {
  if (transforms.length === 0) return null;
  const sum: Vector3 = [0, 0, 0];
  for (const transform of transforms) {
    const location = transform.mode === 1 ? cellLocation(transform.cell) : transform.location;
    sum[0] += location[0];
    sum[1] += location[1];
    sum[2] += location[2];
  }
  return [sum[0] / transforms.length, sum[1] / transforms.length, sum[2] / transforms.length];
}

export function transformsEqual(a: EditorTransform, b: EditorTransform): boolean {
  if (a.mode !== b.mode) return false;
  if (a.mode === 1 && b.mode === 1) {
    return a.rotationIndex === b.rotationIndex && a.cell.every((axis, index) => axis === b.cell[index]);
  }
  const free = b as Extract<EditorTransform, { mode: 2 }>;
  const self = a as Extract<EditorTransform, { mode: 2 }>;
  return (["location", "scale", "rotation"] as const).every((field) =>
    self[field].every((axis, index) => axis === free[field][index]));
}

export function colorsEqual(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function paramsEqual(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function actorsEqual(a: EditorActor, b: EditorActor): boolean {
  return a.itemId === b.itemId
    && a.actorId === b.actorId
    && colorsEqual(a.color, b.color)
    // Without this a change to nothing but 血量 reads as "no change" and the
    // transaction is dropped before it reaches the undo stack.
    && paramsEqual(a.params, b.params)
    && transformsEqual(a.transform, b.transform);
}

/** Keep an actor inside the buildable volume, dragging a free one by its cell. */
export function clampToGrid(transform: EditorTransform, grid: MapGrid): EditorTransform {
  const cell = actorCell(transform);
  return withinGrid(cell, grid) ? transform : moveTransformTo(transform, clampCell(cell, grid));
}

/* -------------------------------------------------------------------------- *
 * Handing one to the writer.
 * -------------------------------------------------------------------------- */

function transformSpec(transform: EditorTransform): TransformSpec {
  return transform.mode === 1
    ? { mode: 1, cell: [...transform.cell], rotationIndex: transform.rotationIndex & 3 }
    : { mode: 2, location: [...transform.location], scale: [...transform.scale], rotation: [...transform.rotation] };
}

/**
 * Hand one actor to the writer, with the parameter tail its item needs.
 *
 * `params` comes from the item catalog rather than from the actor, because the
 * compiled scene does not carry an actor's custom properties -- `UGCA/2` stops
 * at the dye -- and this editor has no way to show or change them. A record the
 * user edits keeps its own (the writer copies everything past the dye); a
 * record the user creates gets the item's defaults, which is what the game
 * writes for a freshly placed one.
 */
export function actorSpec(actor: EditorActor, defaults?: readonly number[]): ActorSpec {
  const spec: ActorSpec = {
    transform: transformSpec(actor.transform),
    itemId: actor.itemId,
    actorId: actor.actorId,
    color: actor.color === null ? null : [...actor.color],
  };
  // The actor's own values win; the item's defaults are what a placement that
  // never opened the panel carries, and what an app with no catalog falls back
  // to having none of.
  const params = actor.params.length > 0 ? actor.params : defaults;
  if (params && params.length > 0) spec.params = [...params];
  return spec;
}

/**
 * What changed about a source actor, or null when nothing did.
 *
 * Only the fields that actually differ are named, because an omitted field
 * tells the writer to keep the source bytes -- which is how a mode 3 record's
 * byte scale, an undecoded `unknownValue` and any parameters past the dye
 * survive an edit to a neighbouring field.
 */
export function actorEditSpec(current: EditorActor, source: EditorActor): ActorEditSpec | null {
  const edit: ActorEditSpec = { index: source.id };
  if (!transformsEqual(current.transform, source.transform)) edit.transform = transformSpec(current.transform);
  if (current.itemId !== source.itemId) edit.itemId = current.itemId;
  // Only ever 0 -> something: connecting an actor the file wrote unconnected is
  // the one thing that gives a record an `Ord` it did not have, and changing one
  // it already had would re-point every link that names it.
  if (current.actorId !== source.actorId) edit.actorId = current.actorId;
  if (current.color !== null && !colorsEqual(current.color, source.color)) edit.color = [...current.color];
  if (!paramsEqual(current.params, source.params)) edit.params = [...current.params];
  return edit.transform || edit.itemId !== undefined || edit.actorId !== undefined || edit.color || edit.params ? edit : null;
}
