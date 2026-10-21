/**
 * The transformer's handles, and what dragging one means.
 *
 * The editor's other gestures all reduce to "which cell is the pointer over",
 * which is a question about a plane (`drag.ts`). A transform handle asks a
 * different one: the pointer is being dragged *along a line* or *around a
 * circle* that is fixed in the world, and what matters is how far it has got
 * since the press. Neither answer comes from a cell, so none of the layer
 * machinery helps.
 *
 * Three primitives cover every handle:
 *
 * - **Along a line.** The closest approach between the pointer's ray and the
 *   axis, as a distance along that axis. This drives both the arrows (move) and
 *   the boxes (scale), which differ only in what they do with the number.
 * - **On a plane.** Where the ray meets the plane through the gizmo. This
 *   drives the plane handles, and the camera-facing plane drives uniform scale.
 * - **Around a circle.** The angle of that plane point about the gizmo's
 *   centre, unwrapped so a ring can be turned past half a revolution without
 *   the angle jumping to the other sign.
 *
 * Everything here is in the *scene's* axes and metres -- X right, Y up, Z
 * towards the viewer -- because that is what a pointer produces and what three
 * draws. `actors.ts` is where the result crosses into Unreal's centimetres and
 * degrees.
 *
 * Kept free of three's scene graph (a bare `Ray` is all it needs) so it can be
 * tested directly, exactly as `PlaneDrag` is.
 */

// 中文：变换手柄的射线数学——沿线、平面与绕圆三种拖拽原语。
import { Plane, Ray, Vector3 } from "three";

// 中文：正在拖拽的手柄类型。
/** Which of the gizmo's parts is being held. */
export type GizmoHandle =
  /** One arrow or one box: move or scale along a single axis. */
  | { kind: "axis"; axis: 0 | 1 | 2 }
  /** One quad: move in the plane this axis is normal to. */
  | { kind: "plane"; axis: 0 | 1 | 2 }
  /** One ring: turn about a single axis. */
  | { kind: "ring"; axis: 0 | 1 | 2 }
  /** The centre: scale all three axes together. */
  | { kind: "uniform" };

// 中文：整体 gizmo 的平移/旋转/缩放模式。
/** What a drag of the whole gizmo does. */
export type TransformMode = "translate" | "rotate" | "scale";

/** The scene's three axes, in the order the handles are held in. */
export const GIZMO_AXES: readonly [number, number, number][] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

/**
 * A handle's colour, by the scene axis it runs along.
 *
 * The same three hues `RegionGizmo` paints its face handles with, so the two
 * gizmos cannot disagree about which colour means which direction -- there the
 * table is indexed by cell axis, here by the scene axis, and these are the same
 * colours seen from the other end of that mapping.
 */
export const AXIS_COLORS = [0xe0705f, 0x74d68a, 0x6f9fe0];
export const AXIS_ACTIVE = [0xffb3a6, 0xbdf2c9, 0xbcd8ff];
export const HANDLE_HOVER = 0xffffff;

export function handlesEqual(a: GizmoHandle | null, b: GizmoHandle | null): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind) return false;
  return a.kind === "uniform" || b.kind === "uniform" ? true : a.axis === (b as { axis: number }).axis;
}

/**
 * How nearly parallel a ray and an axis may be before the answer is nonsense.
 *
 * Looking straight down an arrow, every point on it projects to the same place,
 * so "how far along" has no answer at all -- and the arithmetic does not say so,
 * it returns an enormous number instead. Refusing leaves the drag where it was,
 * which is the only honest thing to show for a pointer that cannot address the
 * axis it is holding.
 */
const PARALLEL_EPSILON = 1e-4;

// 中文：射线与轴的最近点在轴上的参数，平行时返回 null。
/** How far along `axis` from `origin` the ray comes closest. Null if parallel. */
export function axisParameter(ray: Ray, origin: Vector3, axis: Vector3): number | null {
  const w0 = new Vector3().subVectors(ray.origin, origin);
  const b = ray.direction.dot(axis);
  const denominator = 1 - b * b;
  if (Math.abs(denominator) < PARALLEL_EPSILON) return null;
  const value = (axis.dot(w0) - b * ray.direction.dot(w0)) / denominator;
  return Number.isFinite(value) ? value : null;
}

const scratchPlane = new Plane();

// 中文：射线与平面的交点。
/** Where the ray meets the plane through `origin` with this normal. */
export function planePoint(ray: Ray, origin: Vector3, normal: Vector3, target: Vector3): Vector3 | null {
  scratchPlane.setFromNormalAndCoplanarPoint(normal, origin);
  return ray.intersectPlane(scratchPlane, target);
}

// 中文：平面交点相对参考方向的夹角。
/**
 * The angle of the ray's plane hit about `origin`, measured from `reference`.
 *
 * Not an absolute bearing -- there is no natural zero on a ring -- but a value
 * that a later call can be subtracted from, which is all a drag needs.
 */
export function ringAngle(ray: Ray, origin: Vector3, normal: Vector3, reference: Vector3): number | null {
  const point = planePoint(ray, origin, normal, new Vector3());
  if (!point) return null;
  const offset = point.sub(origin);
  const cross = new Vector3().crossVectors(normal, reference);
  return Math.atan2(offset.dot(cross), offset.dot(reference));
}

// 中文：把角度差折回 (-π, π]，避免跨半圈跳变。
/** Fold an angle difference into (-pi, pi], so a ring can be crossed either way. */
export function unwrapAngle(delta: number): number {
  const folded = ((delta + Math.PI) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
  return folded - Math.PI;
}

// 中文：按步长吸附，步长为 0 时不吸附。
/** Round to the nearest multiple of `step`; a step of zero means no snapping. */
export function snapTo(value: number, step: number): number {
  if (!Number.isFinite(step) || step <= 0) return value;
  return Math.round(value / step) * step;
}

/** Any vector at right angles to this one, for a ring to measure angles from. */
function perpendicular(axis: Vector3): Vector3 {
  const other = Math.abs(axis.x) < 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0);
  return new Vector3().crossVectors(axis, other).normalize();
}

// 中文：各模式使用的吸附步长。
/** The snapping a drag obeys, in the units each mode works in. */
export interface GizmoSnap {
  /** Scene metres. */
  translate: number;
  /** Degrees. */
  rotate: number;
  /** A factor, so 0.25 means quarter steps. */
  scale: number;
}

export const DEFAULT_SNAP: GizmoSnap = { translate: 0.1, rotate: 15, scale: 0.25 };

/**
 * How small a scale factor a drag may reach.
 *
 * Zero exactly, and deliberately: a flattened block is a legitimate thing to
 * ask a transformer for, the file has a float to put it in, and refusing it
 * here would be second-guessing a request the format supports. What is refused
 * is the *other* side of zero -- dragging a handle back through the gizmo's
 * centre and out the far side would mirror the block, which no compact record
 * can express and which reverses its triangle winding.
 */
const MIN_SCALE = 0;

// 中文：一次手柄按下-拖动-释放的累积状态。
/**
 * One press-drag-release on a handle.
 *
 * Mirrors `PlaneDrag`: the press is remembered, `track` folds each new ray into
 * a running answer, and the answer is read off a getter. Nothing here touches
 * the map -- the controller previews with it and commits once on release, which
 * is what makes a whole gesture one entry in the undo stack rather than one per
 * frame.
 */
export class GizmoDrag {
  readonly handle: GizmoHandle;
  readonly mode: TransformMode;
  private readonly origin: Vector3;
  /** The unit axis this handle works along or about, in scene space. */
  private readonly axis: Vector3;
  /** Where angles on a ring are measured from. */
  private readonly reference: Vector3;
  /** The press's own reading, which every later one is measured against. */
  private readonly start: number;
  /** For a plane or uniform drag, the press's point rather than a scalar. */
  private readonly startPoint: Vector3 | null;
  /** The running answer, in scene units. */
  private offset = new Vector3();
  private angle = 0;
  private factor = new Vector3(1, 1, 1);
  private live = true;

  constructor(
    handle: GizmoHandle,
    mode: TransformMode,
    origin: Vector3,
    press: Ray,
    viewNormal: Vector3,
  ) {
    this.handle = handle;
    this.mode = mode;
    this.origin = origin.clone();
    this.axis = handle.kind === "uniform"
      ? viewNormal.clone().normalize()
      : new Vector3(...GIZMO_AXES[handle.axis]);
    this.reference = perpendicular(this.axis);
    if (handle.kind === "plane" || handle.kind === "uniform") {
      const point = planePoint(press, this.origin, this.axis, new Vector3());
      this.startPoint = point ? point.clone() : null;
      this.start = 0;
      // A press whose ray never met its own plane cannot be measured against
      // anything, so the drag reports nothing rather than a wrong number.
      this.live = this.startPoint !== null;
      return;
    }
    this.startPoint = null;
    if (handle.kind === "ring") {
      const angle = ringAngle(press, this.origin, this.axis, this.reference);
      this.start = angle ?? 0;
      this.live = angle !== null;
      return;
    }
    const parameter = axisParameter(press, this.origin, this.axis);
    this.start = parameter ?? 0;
    this.live = parameter !== null;
  }

  /** Whether the press produced a reading the drag can be measured against. */
  get valid(): boolean { return this.live; }

  /** The move, in scene metres. Zero for a drag that is not a move. */
  get translation(): Vector3 { return this.offset.clone(); }

  /** The turn, as a scene axis and an angle in radians. */
  get rotation(): { axis: Vector3; angle: number } {
    return { axis: this.axis.clone(), angle: this.angle };
  }

  /** The scale, as a factor per scene axis. */
  get scale(): Vector3 { return this.factor.clone(); }

  /** Whether the drag has actually moved off its press. */
  get moved(): boolean {
    if (this.mode === "rotate") return this.angle !== 0;
    if (this.mode === "scale") return this.factor.x !== 1 || this.factor.y !== 1 || this.factor.z !== 1;
    return this.offset.lengthSq() > 0;
  }

  // 中文：把新的指针射线折入当前结果。
  /**
   * Fold a new pointer ray into the answer. Reports whether it changed.
   *
   * `snapping` is live rather than fixed at the press, so releasing Ctrl part way
   * through a drag snaps what is already there instead of only what comes next.
   */
  track(ray: Ray, snap: GizmoSnap, snapping: boolean): boolean {
    if (!this.live) return false;
    if (this.mode === "rotate") return this.trackRing(ray, snapping ? snap.rotate : 0);
    if (this.mode === "scale") return this.trackScale(ray, snapping ? snap.scale : 0);
    return this.trackMove(ray, snapping ? snap.translate : 0);
  }

  private trackMove(ray: Ray, step: number): boolean {
    const next = new Vector3();
    if (this.handle.kind === "plane") {
      if (!this.startPoint) return false;
      const point = planePoint(ray, this.origin, this.axis, new Vector3());
      if (!point) return false;
      next.subVectors(point, this.startPoint);
      // Snapped per axis rather than along the drag, so a plane move lands on
      // the same lattice an axis move would have.
      next.set(snapTo(next.x, step), snapTo(next.y, step), snapTo(next.z, step));
    } else {
      const parameter = axisParameter(ray, this.origin, this.axis);
      if (parameter === null) return false;
      next.copy(this.axis).multiplyScalar(snapTo(parameter - this.start, step));
    }
    if (next.equals(this.offset)) return false;
    this.offset = next;
    return true;
  }

  private trackRing(ray: Ray, step: number): boolean {
    const angle = ringAngle(ray, this.origin, this.axis, this.reference);
    if (angle === null) return false;
    const degrees = snapTo(unwrapAngle(angle - this.start) * 180 / Math.PI, step);
    const next = degrees * Math.PI / 180;
    if (next === this.angle) return false;
    this.angle = next;
    return true;
  }

  // 中文：缩放取指针到枢轴的距离比，避免逐帧累加漂移。
  /**
   * Scale as the ratio of where the pointer is to where it pressed.
   *
   * Ratio rather than an offset, because that is the gesture every 3D editor
   * has taught: drag the handle twice as far from the centre and the thing is
   * twice as big, and drag it back onto the centre and the thing collapses --
   * which is the honest way to reach a scale of zero, and the reason zero is
   * the floor rather than some small positive epsilon.
   */
  private trackScale(ray: Ray, step: number): boolean {
    let ratio: number;
    if (this.handle.kind === "uniform") {
      if (!this.startPoint) return false;
      const point = planePoint(ray, this.origin, this.axis, new Vector3());
      if (!point) return false;
      const base = this.startPoint.distanceTo(this.origin);
      if (base < PARALLEL_EPSILON) return false;
      ratio = point.distanceTo(this.origin) / base;
    } else {
      const parameter = axisParameter(ray, this.origin, this.axis);
      if (parameter === null) return false;
      if (Math.abs(this.start) < PARALLEL_EPSILON) return false;
      ratio = parameter / this.start;
    }
    const snapped = Math.max(MIN_SCALE, snapTo(ratio, step));
    const next = this.handle.kind === "uniform"
      ? new Vector3(snapped, snapped, snapped)
      : new Vector3(
        this.handle.axis === 0 ? snapped : 1,
        this.handle.axis === 1 ? snapped : 1,
        this.handle.axis === 2 ? snapped : 1,
      );
    if (next.equals(this.factor)) return false;
    this.factor = next;
    return true;
  }
}
