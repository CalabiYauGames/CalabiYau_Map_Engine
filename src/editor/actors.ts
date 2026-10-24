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

// 中文：单个 actor 的编辑表示——三种持久化变换模式、镜像、旋转与缩放运算。
import type { ActorRecord } from "../api/contracts";
import type { ActorEditSpec, ActorSpec, TransformSpec } from "../data/compileInWorker";
import type { MapGrid } from "../data/mapGrid";
import { linearRgb } from "./linearColor";
import {
  cellFromLocation,
  cellLocation,
  cellOrigin,
  clampCell,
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
  scaleByFactors,
  sceneToUeLocation,
  signedAngle,
  snapLocation,
  swapScaleAxes,
  ueLocationToScene,
  ueRotationToQuaternion,
  worldScaleToLocalAxes,
  type Quaternion,
  type Vector3,
} from "./transform";

// 中文：变换的三种持久化形态：网格单元、自由变换、仅位移/缩放的自由变换。
export type EditorTransform =
  | { mode: 1; cell: Cell; rotationIndex: number }
  | { mode: 2; location: Vector3; scale: Vector3; rotation: Vector3 }
  | { mode: 3; location: Vector3; scale: Vector3 };

export type PersistentTransformMode = EditorTransform["mode"];

/** One of Unreal's X, Y and Z axes. */
export type TransformAxis = 0 | 1 | 2;

/** The only shipped building surface whose mesh has the symmetry used below. */
export const HORIZONTALLY_MIRRORABLE_SLOPE_ITEM_ID = 7;

/** Native singleton carrying 推塔射击 module settings; it has no scene mesh. */
export const MOSA_SETTINGS_ITEM_ID = 999;

type FreeEditorTransform = Extract<EditorTransform, { mode: 2 }>;

/**
 * Exact counterparts for an operation whose angle arithmetic is only nearly
 * involutive in IEEE-754. Editor transforms are immutable, so pairing the two
 * objects lets a second toggle (including after undo/redo) return the original
 * authored values bit for bit without putting transient metadata in the file.
 */
const slopeHorizontalMirrorPairs = new WeakMap<FreeEditorTransform, FreeEditorTransform>();

export interface TransformCapabilities {
  rotateAxes: readonly [boolean, boolean, boolean];
  scale: boolean;
}

// 中文：求一组变换共同支持的旋转轴与缩放能力。
/** Capabilities every selected record can persist at the same time. */
export function transformCapabilities(transforms: readonly EditorTransform[]): TransformCapabilities {
  return {
    rotateAxes: [0, 1, 2].map((axis) => transforms.every((transform) =>
      transform.mode === 2 || (transform.mode === 1 && axis === 1))) as [boolean, boolean, boolean],
    scale: transforms.every((transform) => transform.mode !== 1),
  };
}

/** White is the neutral dye multiplier: it reveals the item's own material. */
export const DEFAULT_DYE_COLOR = [1, 1, 1] as const;

/** Null is also neutral: it means this actor has no player-authored dye. */
export function isDefaultDyeColor(color: readonly number[] | null): boolean {
  return color === null || (
    color[0] === DEFAULT_DYE_COLOR[0]
    && color[1] === DEFAULT_DYE_COLOR[1]
    && color[2] === DEFAULT_DYE_COLOR[2]
  );
}

// 中文：可编辑 actor：id、物品、变换、染色与自定义参数。
export interface EditorActor {
  /** Source record index when >= 0; a session-local counter when negative. */
  id: number;
  itemId: number;
  actorId: number;
  transform: EditorTransform;
  /**
   * Raw linear float32 dye, or null for an actor nobody has dyed.
   *
   * Null is the state of every item the build menu will not dye, and of a
   * record whose parameters do not read as a colour. It means "leave the dye
   * alone", never "write no dye" -- the game stores white for those and reads
   * it back regardless, so a record without one does not load.
   */
  color: [number, number, number] | null;
  /**
   * The gameplay values the record carries after the dye, in the order the
   * item's `CustomProperty` lists them. Item 999 is the one exception: it is a
   * hidden native settings actor and keeps its complete uint32 float words.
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

function recordColor(record: ActorRecord): [number, number, number] | null {
  if (!record.hasColor) return null;
  return linearRgb(record.color);
}

// 中文：从编译后的 actor 记录还原编辑形态。
/** Recover the authoring form without changing the record's persistence mode. */
export function actorFromRecord(record: ActorRecord, params: readonly number[] = []): EditorActor {
  const rotation = quaternionToUeRotation(record.quaternion as Quaternion);
  const location = sceneToUeLocation(record.position);
  const base = {
    id: record.recordIndex,
    itemId: record.itemId,
    actorId: record.actorId,
    color: record.itemId === MOSA_SETTINGS_ITEM_ID ? null : recordColor(record),
    params: [...params],
  };
  if (record.transformMode === 1) {
    return { ...base, transform: { mode: 1, cell: cellFromLocation(location), rotationIndex: compactRotationIndex(rotation) ?? 0 } };
  }
  if (record.transformMode === 3) {
    return { ...base, transform: { mode: 3, location, scale: mode3Scale(swapScaleAxes(record.scale)) } };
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

// 中文：把编辑变换换算为渲染用的位置、四元数与缩放。
export function scenePlacement(transform: EditorTransform): ScenePlacement {
  if (transform.mode === 1) {
    return {
      position: cellOrigin(transform.cell),
      quaternion: ueRotationToQuaternion(COMPACT_ROTATIONS[transform.rotationIndex & 3]),
      scale: [1, 1, 1],
    };
  }
  if (transform.mode === 3) {
    return {
      position: ueLocationToScene(transform.location),
      quaternion: ueRotationToQuaternion([0, 0, 0]),
      scale: swapScaleAxes(transform.scale),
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
  if (transform.mode === 1) return [...COMPACT_ROTATIONS[transform.rotationIndex & 3]];
  return transform.mode === 2 ? [...transform.rotation] : [0, 0, 0];
}

/** Where an actor sits in Unreal centimetres, whichever transform it uses. */
export function actorLocation(transform: EditorTransform): Vector3 {
  return transform.mode === 1 ? cellLocation(transform.cell) : [...transform.location];
}

export function actorScale(transform: EditorTransform): Vector3 {
  return transform.mode === 1 ? [1, 1, 1] : [...transform.scale];
}

// 中文：把浮点缩放量化为 mode 3 的无符号 uint8 整数。
/** The exact integer scale range encoded by mode 3's three uint8 fields. */
export function mode3Scale(scale: readonly number[]): Vector3 {
  return [0, 1, 2].map((axis) => {
    const input = scale[axis];
    if (!Number.isFinite(input)) return 0;
    // A target divided by its starting scale and multiplied back can land one
    // ULP below the same integer. Preserve truncation for real fractions while
    // keeping a gizmo's exact integer target exact through that round trip.
    const nearest = Math.round(input);
    const stable = Math.abs(input - nearest) <= Number.EPSILON * Math.max(1, Math.abs(input)) * 8
      ? nearest
      : input;
    const value = Math.trunc(stable);
    return Math.max(0, Math.min(255, value));
  }) as Vector3;
}

/** The starting transform the game will persist for a newly placed item. */
export function placedTransform(mode: PersistentTransformMode, cell: Cell, rotationIndex: number): EditorTransform {
  if (mode === 1) return { mode: 1, cell: [...cell], rotationIndex: rotationIndex & 3 };
  const location = cellLocation(cell);
  return mode === 2
    ? { mode: 2, location, scale: [1, 1, 1], rotation: [...COMPACT_ROTATIONS[rotationIndex & 3]] }
    : { mode: 3, location, scale: [1, 1, 1] };
}

// 中文：按记录模式收敛变换，避免展示无法持久化的值。
/**
 * Apply the constraints of the record mode selected by the actor's native
 * class. A mode is never promoted by editing: the game chooses it again while
 * saving, so displaying a mode-2-only value on a mode-1 actor would promise a
 * transform that disappears on the next load.
 */
export function normalizeTransform(transform: EditorTransform): EditorTransform {
  if (transform.mode === 1) {
    return {
      mode: 1,
      cell: transform.cell.map((axis) => Math.round(axis)) as Cell,
      rotationIndex: transform.rotationIndex & 3,
    };
  }
  if (transform.mode === 3) return { ...transform, scale: mode3Scale(transform.scale) };
  return transform;
}

// 中文：提升为自由变换（mode 2），以便旋转或缩放。
/** The free form of a transform, so scale and free rotation have somewhere to go. */
export function promoteTransform(transform: EditorTransform): Extract<EditorTransform, { mode: 2 }> {
  if (transform.mode === 2) return transform;
  if (transform.mode === 3) {
    return { mode: 2, location: [...transform.location], scale: [...transform.scale], rotation: [0, 0, 0] };
  }
  return {
    mode: 2,
    location: cellLocation(transform.cell),
    scale: [1, 1, 1],
    rotation: [...COMPACT_ROTATIONS[transform.rotationIndex & 3]],
  };
}

// 中文：把任意变换重新表达为指定持久化模式。
/** Re-express a transform in the persistence mode selected by its native item. */
export function transformForMode(transform: EditorTransform, mode: PersistentTransformMode): EditorTransform {
  if (mode === 2) return promoteTransform(transform);
  if (mode === 3) {
    return {
      mode: 3,
      location: actorLocation(transform),
      scale: mode3Scale(actorScale(transform)),
    };
  }
  return {
    mode: 1,
    cell: cellFromLocation(actorLocation(transform)),
    rotationIndex: compactRotationIndex(actorRotation(transform)) ?? 0,
  };
}

// 中文：按网格步长平移，自由变换同时吸附到厘米。
export function translateTransform(transform: EditorTransform, delta: Cell): EditorTransform {
  if (transform.mode === 1) {
    return { mode: 1, cell: [transform.cell[0] + delta[0], transform.cell[1] + delta[1], transform.cell[2] + delta[2]], rotationIndex: transform.rotationIndex };
  }
  return {
    ...transform,
    location: snapLocation([
      transform.location[0] + delta[0] * 100,
      transform.location[1] + delta[1] * 100,
      transform.location[2] + delta[2] * 100,
    ]),
  };
}

export function moveTransformTo(transform: EditorTransform, cell: Cell): EditorTransform {
  return translateTransform(transform, [
    cell[0] - actorCell(transform)[0],
    cell[1] - actorCell(transform)[1],
    cell[2] - actorCell(transform)[2],
  ]);
}

// 中文：在选区包围盒内按轴镜像布局，而非使用负缩放。
/**
 * Move an actor to the cell reflected across one axis of a selection's bounds.
 *
 * This is deliberately a layout flip rather than a negative scale. Compact
 * transforms have no scale, mode 3 stores only unsigned scale, and the batched
 * renderer cannot draw a negative determinant reliably. Moving by whole cells
 * keeps a free actor's offset within its cell, rotation and scale untouched.
 */
export function flipTransformInCells(
  transform: EditorTransform,
  axis: TransformAxis,
  axisSum: number,
): EditorTransform {
  const source = actorCell(transform);
  const target: Cell = [...source];
  target[axis] = axisSum - source[axis];
  return moveTransformTo(transform, target);
}

// 中文：Item 7 斜坡的水平镜像，保持正交旋转并使用成对缓存。
/**
 * Mirror Item 7 across Unreal's world X axis without introducing a negative scale.
 *
 * Its plate mesh is symmetric across local Y, so `Fx * R * Fy` is the reflected
 * placement and remains a proper rotation. In FRotator terms that is exactly
 * `(pitch, 180 - yaw, -roll)`, including for an arbitrarily tilted plate.
 */
export function mirrorSlopeHorizontalTransform(transform: EditorTransform): EditorTransform {
  if (transform.mode !== 2) return transform;
  const paired = slopeHorizontalMirrorPairs.get(transform);
  if (paired) return paired;
  const [pitch, sourceYaw, roll] = transform.rotation;
  // Loaded/editor-authored mode-2 transforms already keep yaw in [0, 360).
  // Avoid folding that common case again: `% 360` can change its final bit,
  // which would make two mirrors look dirty despite returning to the same pose.
  const yaw = Number.isFinite(sourceYaw) && sourceYaw >= 0 && sourceYaw < 360
    ? sourceYaw
    : normalizeAngle(sourceYaw);
  // Keep the reflected yaw canonical. IEEE subtraction is not bit-involutive,
  // so the pair cache above handles the exact second toggle.
  const mirroredYaw = yaw <= 180 ? 180 - yaw : 540 - yaw;
  const mirrored: FreeEditorTransform = {
    ...transform,
    rotation: [pitch, mirroredYaw, signedAngle(-roll)],
  };
  slopeHorizontalMirrorPairs.set(transform, mirrored);
  slopeHorizontalMirrorPairs.set(mirrored, transform);
  return mirrored;
}

// 中文：绕枢轴旋转四分之一圈的整数倍，并同步旋转索引/偏航角。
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
  if (moved.mode === 3) return moved;
  const rotation = moved.rotation;
  return { ...moved, rotation: [rotation[0], normalizeAngle(rotation[1] + steps * 90), rotation[2]] };
}

export function withScale(transform: EditorTransform, scale: Vector3): EditorTransform {
  if (transform.mode === 1) return transform;
  if (transform.mode === 3) return { ...transform, scale: mode3Scale(scale) };
  return { ...transform, scale: [...scale] };
}

export function withRotation(transform: EditorTransform, rotation: Vector3): EditorTransform {
  if (transform.mode === 3) return transform;
  if (transform.mode === 1) {
    // The native writer accepts only an exact yaw-only quarter turn. It does
    // not choose the nearest direction for an arbitrary rotator, so retaining
    // the previous value is the only preview that survives a game resave.
    const rotationIndex = compactRotationIndex(rotation);
    return rotationIndex === null ? transform : { ...transform, rotationIndex };
  }
  return { ...transform, rotation: [signedAngle(rotation[0]), normalizeAngle(rotation[1]), signedAngle(rotation[2])] };
}

/* -------------------------------------------------------------------------- *
 * The transformer: free moves, turns and scales about a pivot.
 *
 * `translateTransform` and `rotateTransform` above are the grid's versions of
 * these -- grid-cell steps and quarter turns, which is what the arrow keys and
 * R produce. These three are what a dragged handle produces instead. Each
 * keeps the actor's native persistence mode and quantises anything that mode
 * cannot store, so the viewport always matches the next saved-and-reloaded map.
 * -------------------------------------------------------------------------- */

// 中文：按 Unreal 厘米偏移自由移动，可离开网格。
/** Shift by an Unreal centimetre delta, off the grid if it has to. */
export function offsetTransform(transform: EditorTransform, delta: Vector3): EditorTransform {
  if (delta.every((axis) => axis === 0)) return transform;
  const location = actorLocation(transform);
  const moved = snapLocation([
    location[0] + delta[0],
    location[1] + delta[1],
    location[2] + delta[2],
  ]);
  if (transform.mode === 1) return { ...transform, cell: cellFromLocation(moved) };
  return { ...transform, location: moved };
}

// 中文：绕枢轴以场景四元数旋转 actor。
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
  const location = actorLocation(transform);
  // `ueLocationToScene` is a pure basis change with no offset, so it carries a
  // difference of two locations as faithfully as it carries a point.
  const offset = ueLocationToScene([
    location[0] - pivot[0],
    location[1] - pivot[1],
    location[2] - pivot[2],
  ]);
  const moved = sceneToUeLocation(rotateVector(spin, offset));
  const nextLocation = snapLocation([pivot[0] + moved[0], pivot[1] + moved[1], pivot[2] + moved[2]]);
  if (transform.mode === 3) return { ...transform, location: nextLocation };
  const rotation = quaternionToUeRotation(multiplyQuaternions(spin, ueRotationToQuaternion(actorRotation(transform))));
  if (transform.mode === 1) {
    return withRotation({ ...transform, cell: cellFromLocation(nextLocation) }, rotation);
  }
  return { ...transform, location: nextLocation, rotation };
}

/**
 * Scale an actor, and its distance from a pivot, by a factor per Unreal axis.
 *
 * Both the offset and the rendered dimensions scale along the world axes.
 * Cardinal rotations permute the actor's local axes, so the factors must be
 * remapped before multiplying its stored scale. Freely tilted actors retain
 * local-axis scaling because a world-space stretch would introduce shear that
 * the native transform cannot store.
 *
 * A factor of zero is allowed through: a flattened block is a thing a builder
 * can legitimately ask for, and the file has somewhere to put it.
 * On a later outward gesture, a collapsed axis grows from a unit-scale basis;
 * factor one is still neutral and untouched zero axes stay collapsed.
 */
export interface Mode3ScaleResult {
  /** The exact uint8 scale that mode 3 will persist. */
  scale: Vector3;
  /** Per-axis factor that reaches that integer from the actor's own basis. */
  factor: Vector3;
}

/** Resolve a raw scale gesture against one mode-3 actor's starting scale. */
export function mode3ScaleResult(scale: readonly number[], factor: readonly number[], recoverZero = true): Mode3ScaleResult {
  const basis = mode3Scale(scale);
  const rawFactor = [0, 1, 2].map((axis) => Number.isFinite(factor[axis]) ? factor[axis] : 0) as Vector3;
  const grown = scaleByFactors(basis, rawFactor, recoverZero);
  // Native mode 3 conversion truncates before writing each uint8. Reuse the
  // same normalization, with a minimum of one for a recovering zero axis.
  const result = mode3Scale(grown.map((value, axis) => basis[axis] === 0 && value > 0 ? Math.max(1, value) : value));
  const effective: Vector3 = [1, 1, 1];
  for (const axis of [0, 1, 2] as const) {
    // There is no dimension ratio at zero; its pivot offset follows the raw
    // factor while the recovered geometry uses the new absolute scale.
    effective[axis] = basis[axis] > 0 ? result[axis] / basis[axis] : rawFactor[axis];
  }
  return { scale: result, factor: effective };
}

// 中文：以枢轴为中心按各轴因子缩放。
export function scaleTransformAbout(transform: EditorTransform, factor: Vector3, pivot: Vector3, recoverZero = true): EditorTransform {
  if (transform.mode === 1) return transform;
  const axes = [0, 1, 2] as const;
  if (transform.mode === 3) {
    const resolved = mode3ScaleResult(transform.scale, factor, recoverZero);
    const location = snapLocation(axes.map((axis) =>
      pivot[axis] + (transform.location[axis] - pivot[axis]) * resolved.factor[axis]) as Vector3);
    return { ...transform, location, scale: resolved.scale };
  }
  const location = snapLocation(axes.map((axis) => pivot[axis] + (transform.location[axis] - pivot[axis]) * factor[axis]) as Vector3);
  const localFactor = worldScaleToLocalAxes(factor, transform.rotation);
  const scale = scaleByFactors(transform.scale, localFactor, recoverZero);
  return { ...transform, location, scale };
}

// 中文：求一组变换的质心，作为旋转/缩放的枢轴。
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
  if (a.mode === 3 && b.mode === 3) {
    return (["location", "scale"] as const).every((field) =>
      a[field].every((axis, index) => axis === b[field][index]));
  }
  const free = b as Extract<EditorTransform, { mode: 2 }>;
  const self = a as Extract<EditorTransform, { mode: 2 }>;
  return (["location", "scale", "rotation"] as const).every((field) => self[field].every((axis, index) => axis === free[field][index]));
}

export function colorsEqual(a: readonly number[] | null, b: readonly number[] | null): boolean {
  if (a === null || b === null) return a === b;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function paramsEqual(a: readonly number[], b: readonly number[]): boolean {
  // Native NaN tails stay source-owned during unrelated edits.
  return a.length === b.length && a.every((value, index) => value === b[index] || Object.is(value, b[index]));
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

// 中文：把 actor 限制在可建造网格内。
/** Keep an actor inside the buildable volume, dragging a free one by its cell. */
export function clampToGrid(transform: EditorTransform, grid: MapGrid): EditorTransform {
  const cell = actorCell(transform);
  return withinGrid(cell, grid) ? transform : moveTransformTo(transform, clampCell(cell, grid));
}

/* -------------------------------------------------------------------------- *
 * Handing one to the writer.
 * -------------------------------------------------------------------------- */

function transformSpec(transform: EditorTransform): TransformSpec {
  if (transform.mode === 1) return { mode: 1, cell: [...transform.cell], rotationIndex: transform.rotationIndex & 3 };
  if (transform.mode === 3) return { mode: 3, location: [...transform.location], scale: mode3Scale(transform.scale) };
  return { mode: 2, location: [...transform.location], scale: [...transform.scale], rotation: [...transform.rotation] };
}

// 中文：把编辑 actor 转换成写入器所需的 spec。
/**
 * Hand one actor to the writer, with the parameter tail its item needs.
 *
 * `params` comes from the item catalog rather than from the actor, because the
 * compiled scene does not carry an actor's custom properties -- `UGCA/3` stops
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
    color: actor.itemId === MOSA_SETTINGS_ITEM_ID ? null : actor.color === null ? null : linearRgb(actor.color),
  };
  if (actor.itemId === MOSA_SETTINGS_ITEM_ID) {
    spec.rawParamBits = [...actor.params];
    return spec;
  }
  // The actor's own values win; the item's defaults are what a placement that
  // never opened the panel carries, and what an app with no catalog falls back
  // to having none of.
  const params = actor.params.length > 0 ? actor.params : defaults;
  if (params && params.length > 0) spec.params = [...params];
  return spec;
}

// 中文：只输出与原记录不同的字段，便于保留未知字节。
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
  if (current.color !== null && !colorsEqual(current.color, source.color)) edit.color = linearRgb(current.color);
  if (!paramsEqual(current.params, source.params)) {
    if (current.itemId === MOSA_SETTINGS_ITEM_ID) edit.rawParamBits = [...current.params];
    else edit.params = [...current.params];
  }
  return edit.transform || edit.itemId !== undefined || edit.actorId !== undefined || edit.color || edit.params || edit.rawParamBits ? edit : null;
}
