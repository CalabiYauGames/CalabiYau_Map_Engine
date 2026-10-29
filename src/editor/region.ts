/**
 * The region box, and the arithmetic of pushing one of its faces about.
 *
 * A box wants three axes and a pointer on a layer can only ever supply two --
 * that is the whole difficulty of boxing a volume in, and `drag.ts` says why the
 * two it does supply have to come off a layer rather than off the scene. What
 * used to answer for the third was a hidden lift mode inside the drag itself,
 * and letting go applied the box immediately,
 * so all three had to be right inside one press.
 *
 * The box here outlives the drag instead. It is a thing on screen with six faces
 * you can take hold of, so the third axis is given the same way the first two
 * were -- by pointing at it -- and giving it wrong costs a second drag rather
 * than an undo. Every way of changing it (a handle, the wheel, Page Up, a number
 * typed into the panel) comes through `withFace` or `moveBox` below, so they
 * cannot disagree about what a box is.
 *
 * The maths lives here rather than in the renderer for the same reason the
 * stroke's does: all it really needs is a `Ray`, and that is testable.
 */

// 中文：区域盒子的面运算——选中、缩放、移动与面手柄拖动。
import type { Ray } from "three";
import type { MapGrid } from "../data/mapGrid";
import { boxBounds, cellBox, type Cell, type CellBox, type Vec3Like } from "./cells";
import { CELL_DIRECTION, SAMPLE_REACH } from "./drag";

// 中文：盒子的一个面（轴 + 端）。
/**
 * One of a box's six faces: an axis, and which end of it.
 *
 * `side` is 0 for the face at the box's `min` on that axis and 1 for the one at
 * its `max`, which is also the sign of the direction the face looks along --
 * `CELL_DIRECTION[axis]` for the max face, its negation for the min one.
 */
export interface RegionFace {
  axis: 0 | 1 | 2;
  side: 0 | 1;
}

// 中文：区域可执行的四种操作。
/**
 * What can be done to a box: the same four verbs the tools offer.
 *
 * Named apart from `EditTool` because the box is pointed at one of them
 * deliberately -- from the panel, or with Enter, which uses whichever tool is
 * armed -- rather than being acted on by whatever happens to be in hand.
 */
export type RegionAction = "fill" | "air-wall" | "erase" | "paint" | "select";

// 中文：轴接近视线方向时不再可拖。
/**
 * When an axis stops being draggable along itself.
 *
 * Past this it points close enough at the eye that its projection is a point:
 * the ray and the axis are nearly the same line, the closest approach between
 * them is anywhere at all, and which way the pointer should move to push the
 * face has no honest answer. The caller falls back to a screen convention.
 */
export const AXIS_ON_SCREEN = 0.9;

// 中文：取某轴的地图长度。
export function gridExtent(grid: MapGrid, axis: 0 | 1 | 2): number {
  return axis === 0 ? grid.x : axis === 1 ? grid.y : grid.z;
}

// 中文：面所在的单元索引。
/** Which cell index this face sits at. */
export function faceValue(box: CellBox, face: RegionFace): number {
  return face.side === 0 ? box.min[face.axis] : box.max[face.axis];
}

// 中文：比较两个面是否相同。
export function facesEqual(a: RegionFace | null, b: RegionFace | null): boolean {
  return a === b || (a !== null && b !== null && a.axis === b.axis && a.side === b.side);
}

// 中文：把面放到指定索引，并处理穿过后翻转的面。
/**
 * Put one face at a given cell index, and say which face it then is.
 *
 * Dragging a face through the one opposite is ordinary rather than exceptional
 * -- it is how a box is turned inside out and pulled the other way -- so the
 * pair is re-spanned by `cellBox` afterwards and the face that was grabbed
 * comes back named as whichever end it now is. Reporting the flip matters: it
 * is what keeps the highlighted handle under the hand that is holding it.
 *
 * Clamped to the map before the span rather than clipped after, because
 * clipping a box that has already been turned around would move the corner
 * nobody touched.
 */
export function withFace(
  box: CellBox,
  face: RegionFace,
  value: number,
  grid: MapGrid | null = null,
): { box: CellBox; face: RegionFace } {
  const limit = grid ? gridExtent(grid, face.axis) : null;
  const rounded = Math.round(value);
  const placed = limit === null ? rounded : Math.max(0, Math.min(limit - 1, rounded));
  const min: Cell = [...box.min];
  const max: Cell = [...box.max];
  if (face.side === 0) min[face.axis] = placed;
  else max[face.axis] = placed;
  const opposite = faceValue(box, { axis: face.axis, side: face.side === 0 ? 1 : 0 });
  // Equal is not a flip: a box one cell thick has both faces in the same place,
  // and swapping the grabbed one there would make the handle jump sides while
  // the hand is still moving through it.
  const flipped = face.side === 0 ? placed > opposite : placed < opposite;
  return {
    box: cellBox(min, max),
    face: flipped ? { axis: face.axis, side: face.side === 0 ? 1 : 0 } : face,
  };
}

// 中文：按整格推拉一个面。
/** Push a face by whole cells: the wheel, Page Up and Page Down, the panel's steps. */
export function resizeFace(
  box: CellBox,
  face: RegionFace,
  delta: number,
  grid: MapGrid | null = null,
): { box: CellBox; face: RegionFace } {
  return withFace(box, face, faceValue(box, face) + delta, grid);
}

// 中文：整体平移盒子，保持尺寸。
/**
 * Slide the whole box, keeping its size.
 *
 * Clamped rather than clipped, and the clamp is on the *movement*: a box shoved
 * at the edge of the map should stop there whole, not be shaved down one layer
 * per press until nothing is left.
 */
export function moveBox(box: CellBox, delta: Cell, grid: MapGrid | null = null): CellBox {
  const min: Cell = [...box.min];
  const max: Cell = [...box.max];
  for (const axis of [0, 1, 2] as const) {
    let step = Math.round(delta[axis]);
    if (grid) {
      const limit = gridExtent(grid, axis);
      step = Math.max(-box.min[axis], Math.min(limit - 1 - box.max[axis], step));
    }
    min[axis] += step;
    max[axis] += step;
  }
  return { min, max };
}

// 中文：盒子的场景中心（米）。
/** The middle of a box, in the scene's own metres. */
export function boxCentre(box: CellBox): [number, number, number] {
  const bounds = boxBounds(box);
  return [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];
}

// 中文：面手柄在场景中的位置。
/**
 * Where a face's handle stands, in the scene.
 *
 * Reached by stepping out of the centre along the face's own direction rather
 * than by reading a corner of `boxBounds`, because two of the three cell axes
 * run backwards along the scene's -- so "the max face" is at the scene minimum
 * on those two, and writing that out per axis is three chances to get a sign
 * wrong. One cell is one metre, so half the box's extent in cells is half its
 * extent in metres.
 */
export function faceAnchor(box: CellBox, face: RegionFace): [number, number, number] {
  const centre = boxCentre(box);
  const direction = CELL_DIRECTION[face.axis];
  const half = (box.max[face.axis] - box.min[face.axis] + 1) / 2;
  const sign = face.side === 1 ? 1 : -1;
  return [
    centre[0] + direction[0] * half * sign,
    centre[1] + direction[1] * half * sign,
    centre[2] + direction[2] * half * sign,
  ];
}

// 中文：射线沿单元轴到面锚点的最近参数。
/**
 * How far along a cell axis the pointer is, in cells.
 *
 * The honest reading of a handle drag: the axis is a line through the face's
 * own anchor, the pointer is a ray, and the answer is where the two come
 * closest. That tracks the hand in the world rather than at some pixels-per-cell
 * rate, so a face follows the cursor at any distance and under any camera.
 *
 * It has exactly one failure, and it is not a corner case: when the axis points
 * at the eye the two lines are nearly the same line and the closest approach is
 * anywhere along it. A picture on a wall is looked at square on, and the axis
 * its box is thickened along is precisely the one running towards the viewer.
 * So `null` there, and the caller uses a screen convention instead.
 */
export function axisParameterOf(
  ray: Ray,
  anchor: readonly [number, number, number],
  axis: 0 | 1 | 2,
): number | null {
  const direction = CELL_DIRECTION[axis];
  const ux = ray.direction.x;
  const uy = ray.direction.y;
  const uz = ray.direction.z;
  const along = ux * direction[0] + uy * direction[1] + uz * direction[2];
  if (Math.abs(along) >= AXIS_ON_SCREEN) return null;
  const wx = ray.origin.x - anchor[0];
  const wy = ray.origin.y - anchor[1];
  const wz = ray.origin.z - anchor[2];
  const onRay = wx * ux + wy * uy + wz * uz;
  const onAxis = wx * direction[0] + wy * direction[1] + wz * direction[2];
  // Minimising |w + s*u - t*d| over both lines and eliminating s. The
  // denominator is zero exactly when they are parallel, which the test above
  // has already refused.
  const parameter = (onRay * along - onAxis) / (along * along - 1);
  if (!Number.isFinite(parameter) || Math.abs(parameter) > SAMPLE_REACH) return null;
  return parameter;
}

// 中文：优先选择朝向相机的面。
/**
 * Which face a new box should offer first: the one facing the camera.
 *
 * The box a drag leaves behind is one layer thick, and the next thing anybody
 * does to it is give it depth. Depth runs along the layer's own axis, and of
 * that axis's two faces the one worth handing over is the near one -- pulling
 * the far face grows the box away from the viewer, through whatever it was
 * drawn against.
 */
export function defaultFace(box: CellBox, axis: 0 | 1 | 2, eye: Vec3Like): RegionFace {
  const centre = boxCentre(box);
  const direction = CELL_DIRECTION[axis];
  const towards = (eye.x - centre[0]) * direction[0]
    + (eye.y - centre[1]) * direction[1]
    + (eye.z - centre[2]) * direction[2];
  return { axis, side: towards >= 0 ? 1 : 0 };
}

// 中文：一次面手柄拖动，保持按下时的盒子与面。
/**
 * One face being dragged by its handle.
 *
 * Absolute rather than accumulated, for the reason `PlaneDrag.setLift` is: the
 * pointer says where the face *is*, and a position built up out of per-frame
 * deltas drifts away from the hand as soon as one of them is rounded or a frame
 * is dropped. Everything it needs is fixed at the press -- the box as it stood,
 * the face that was grabbed, and where along the axis the pointer was -- so a
 * drag that returns to where it started returns the box to where it started,
 * however far it wandered in between.
 */
export class FaceDrag {
  private readonly origin: CellBox;
  private readonly grabbed: RegionFace;
  private readonly from: number;

  constructor(box: CellBox, face: RegionFace, parameter: number) {
    this.origin = { min: [...box.min], max: [...box.max] };
    this.grabbed = face;
    this.from = parameter;
  }

  /** The face as it was taken hold of, which is what the axis line is drawn through. */
  get face(): RegionFace { return this.grabbed; }
  /** Where the box stood at the press, for a drag that is cancelled. */
  get box(): CellBox { return { min: [...this.origin.min], max: [...this.origin.max] }; }
  get anchor(): [number, number, number] { return faceAnchor(this.origin, this.grabbed); }

  /** Where the box is with the pointer at this position along the axis. */
  at(parameter: number, grid: MapGrid | null = null): { box: CellBox; face: RegionFace } {
    const moved = parameter - this.from;
    return withFace(this.origin, this.grabbed, faceValue(this.origin, this.grabbed) + moved, grid);
  }
}
