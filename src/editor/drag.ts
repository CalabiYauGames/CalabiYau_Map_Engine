/**
 * What a held left drag is allowed to do to the map.
 *
 * The editor's tools repeat while the button is down -- that is how a wall gets
 * dragged out and how a stripe gets painted -- and repeating is exactly where a
 * 3D tile editor goes wrong, because the thing a tool just did is under the
 * cursor on the very next frame. Place a block and the ray now hits *it*, so
 * the next cell "under the pointer" is one step towards the camera; a single
 * click that lasted a tenth of a second used to leave a short wall pointing at
 * the viewer. Erase has the same shape: deleting a block uncovers whatever was
 * behind it, and the stroke tunnels.
 *
 * Three rules, and each one closes a different half of that loop:
 *
 * 1. **A stroke is confined to one layer.** The press fixes a plane -- the face
 *    that was hit, or the build plane -- and every later sample is the ray
 *    against *that* plane, never against the scene. Geometry the stroke creates
 *    or removes cannot move the answer, because the answer no longer depends on
 *    geometry at all.
 * 2. **The pointer must have moved** since the last thing the stroke did. A
 *    still cursor can never act twice, whatever the renderer does in between.
 * 3. **Each target is taken once per stroke**, so sweeping back over a cell is
 *    not a second edit.
 *
 * A box dragged out obeys the first rule too, for a second reason of its own,
 * and `PlaneDrag` below is where that is spelled out.
 *
 * The maths is here rather than in the renderer so it can be tested against a
 * bare `Ray`, which is all it actually needs.
 */

// 中文：按住拖拽的手势状态——图层锁定、区域框、面手柄与移动。
import { Plane, Ray, Vector3 } from "three";
import type { MapGrid } from "../data/mapGrid";
import { cellAt, cellBox, cellCentre, cellsEqual, clipBox, type Cell, type CellBox, type Vec3Like } from "./cells";
// Type-only, and deliberately: `region.ts` imports `CELL_DIRECTION` from here,
// so a value import back would be a cycle. A type is erased and is not.
import type { RegionFace } from "./region";

/**
 * Which cell axis each scene axis pins.
 *
 * Scene X is cell X, scene Y is the cell's height, and scene Z is cell Y --
 * the basis in `cells.ts`, read the other way round.
 */
const CELL_AXIS_OF_SCENE: readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2] = [0, 2, 1];

/**
 * How far a stroke sample may land from the origin before it is nonsense.
 *
 * A ray nearly parallel to the locked plane meets it a very long way off, and
 * the cell that comes back is not somewhere anybody pointed at. The largest map
 * is 256 cells across, so anything past a hundred thousand metres is noise.
 */
// 中文：采样点离原点的最大合理距离。
export const SAMPLE_REACH = 1e5;

// 中文：左键拖拽的含义。
/** What a left drag with the armed tool means. Set by the app, obeyed by the viewport. */
export type EditDragMode = "stroke" | "select" | "single";

/** Region selection is temporarily owned by the middle mouse button. */
// 中文：中键按下时进入区域手势。
export function regionGestureArmed(mode: EditDragMode, button: number): boolean {
  return mode !== "single" && button === 1;
}

// 中文：松开区域手势后的处理方式。
export type RegionReleaseAction = "discard" | "await-second-point" | "commit";

/**
 * Decide whether one middle-button press drew a box or named its first corner.
 *
 * The same input supports both workflows: crossing a cell commits the existing
 * drag immediately, while a click leaves an anchor for a second click. A miss
 * does neither, even if noisy pointer events claimed that the hand moved.
 */
// 中文：根据是否拖动及是否有盒子决定松开行为。
export function regionReleaseAction(moved: boolean, hasBox: boolean): RegionReleaseAction {
  if (!hasBox) return "discard";
  return moved ? "commit" : "await-second-point";
}

/** A cuboid named by two independently clicked cells, clipped to the map. */
// 中文：两点区域框，并裁剪到地图。
export function twoPointRegionBox(first: Cell, second: Cell, grid: MapGrid): CellBox | null {
  return clipBox(cellBox(first, second), grid);
}

/**
 * A continuous stroke, which acts as it goes.
 *
 * Reported anyway, with nothing in it, because the *gesture* is what the user
 * will expect one press of Ctrl+Z to take back -- not the thirty placements it
 * happened to make on the way.
 */
// 中文：笔刷描边拖拽状态。
export interface StrokeDrag {
  kind: "stroke";
  /** The newest raw pointer cell on the plane fixed by the press. */
  cell: Cell;
  /** The fixed axis, used to keep the live brush preview on that same plane. */
  planeAxis: 0 | 1 | 2;
}

/**
 * A box being dragged out, to be applied whole when the button comes up.
 *
 * The box may be null: a drag that began over nothing at all is a real gesture
 * with a real press behind it, but it has no layer yet and so describes no
 * cells. Reported anyway, so that everything watching a drag -- the readout,
 * and the app's own claim on Page Up and Page Down -- knows one is in progress.
 */
// 中文：区域框拖拽状态。
export interface RegionDrag {
  kind: "region";
  box: CellBox | null;
  /** False until the pointer has actually changed the covered cells. */
  moved: boolean;
  /** The first clicked corner is fixed and the next middle click will commit. */
  awaitingSecondPoint: boolean;
  /**
   * True once the drag has taken its layer from a surface it crossed.
   *
   * Worth reporting because it is the one thing that changes the box without
   * the hand doing it: the readout says so, rather than leaving a box that has
   * turned through ninety degrees to be explained by guesswork.
   */
  replanted?: boolean;
}

/**
 * One face of the standing region box being pushed by its handle.
 *
 * Unlike the two above this one starts from something that is already on
 * screen, so it always has a box to report -- what it is reporting is where
 * that box has got to, live, for the readout and the panel's numbers.
 */
// 中文：区域面手柄拖拽状态。
export interface HandleDrag {
  kind: "face";
  box: CellBox;
  face: RegionFace;
}

/** The selection being dragged somewhere else, in cells. */
// 中文：移动手势的累计位移。
export interface MoveDrag {
  kind: "move";
  delta: Cell;
}

// 中文：进行中的编辑手势。
export type EditDrag = StrokeDrag | RegionDrag | HandleDrag | MoveDrag;

/** A region gesture after release, once its adjustable face has been chosen. */
export interface RegionCommit {
  kind: "region";
  box: CellBox;
  face: RegionFace;
}

// 中文：释放时会落到持久状态的三种手势。
/** The three gestures that apply persistent editor state on release. */
export type EditCommit = RegionCommit | HandleDrag | MoveDrag;

// 中文：画框或推面后共享的区域状态。
/** The shared state produced by drawing a box or pushing one of its faces. */
// 中文：从区域/面手势中取出盒子与面。
export function committedRegion(commit: EditCommit): { box: CellBox; face: RegionFace } | null {
  return commit.kind === "region" || commit.kind === "face"
    ? { box: commit.box, face: commit.face }
    : null;
}

function dominantAxis(normal: Vec3Like): 0 | 1 | 2 {
  const x = Math.abs(normal.x);
  const y = Math.abs(normal.y);
  const z = Math.abs(normal.z);
  if (x >= y && x >= z) return 0;
  return y >= z ? 1 : 2;
}

/**
 * One layer of cells, as something a ray can be measured against.
 *
 * Two jobs, and both are about not depending on what happens to be in the
 * scene. A stroke uses it so that the block it just placed cannot decide where
 * the next one goes; a dragged box uses it as the answer for a pointer aimed at
 * *nothing* -- the sky is where a ray meets neither geometry nor the build
 * plane, and a box whose far corner freezes the moment you look up is a box you
 * cannot draw around anything tall.
 */
// 中文：由按下时的法线固定一个单元轴的层平面。
export class LayerPlane {
  private readonly plane = new Plane();
  private readonly point = new Vector3();
  /** The cell axis this layer pins, and the value it pins it to. */
  readonly axis: 0 | 1 | 2;
  readonly value: number;

  constructor(cell: Cell, normal: Vec3Like) {
    const scene = dominantAxis(normal);
    this.axis = CELL_AXIS_OF_SCENE[scene];
    this.value = cell[this.axis];
    // Through the middle of the layer rather than along one of its faces, so a
    // sample cannot land on the boundary between two cells and round either way.
    const centre = cellCentre(cell);
    this.plane.setFromNormalAndCoplanarPoint(
      new Vector3(scene === 0 ? 1 : 0, scene === 1 ? 1 : 0, scene === 2 ? 1 : 0),
      new Vector3(centre[0], centre[1], centre[2]),
    );
  }

  /** The cell this ray points at on the layer, or null when it misses. */
  cellFor(ray: Ray): Cell | null {
    if (!ray.intersectPlane(this.plane, this.point)) return null;
    const { x, y, z } = this.point;
    if (!Number.isFinite(x) || Math.abs(x) > SAMPLE_REACH) return null;
    if (!Number.isFinite(y) || Math.abs(y) > SAMPLE_REACH) return null;
    if (!Number.isFinite(z) || Math.abs(z) > SAMPLE_REACH) return null;
    return cellAt(this.point);
  }

  /** Whether a cell sits on this layer at all. */
  holds(cell: Cell): boolean {
    return cell[this.axis] === this.value;
  }
}

/** Where a press landed, as much of it as a drag needs to fix its layer. */
// 中文：按下时确定的单元、法线与是否已定型。
export interface DragSeed {
  /** The cell the press named -- the one the armed tool would act on. */
  cell: Cell;
  /** The normal of whatever was under it, which is what orients the layer. */
  normal: Vec3Like;
  /** Whether this is the answer, rather than a guess a surface may replace. */
  settled: boolean;
}

/**
 * Which way in the scene each cell index grows.
 *
 * Cell X and Y run *backwards* along the scene's X and Z -- `cellAt` floors the
 * negated coordinate -- so this is not the identity, and anything that has to
 * draw or drag along a cell axis has to say which way that is. Pinned against
 * `cellAt` by `editorStroke.test.ts`.
 */
export const CELL_DIRECTION: readonly [number, number, number][] = [
  [-1, 0, 0],
  [0, 0, -1],
  [0, 1, 0],
];

/**
 * How far the pointer may travel before a drag stops looking for a layer.
 *
 * Taking the layer from a crossed surface answers the question "which plane did
 * you mean?", and that is a question about the *start* of a gesture. Once a
 * rectangle has been dragged out, the answer is settled by what is on screen,
 * and re-planing it there is never what anybody wanted: the box turns through
 * ninety degrees and jumps somewhere else, mid-drag, because the pointer
 * happened to sweep across the side of a wall on its way. Thirty pixels is
 * about the distance a hand covers before it has committed to a shape.
 */
const ADOPT_RADIUS = 30;

/**
 * Whether an anchor is somewhere the map could plausibly be pointed at.
 *
 * A press ray that meets the newly adopted layer at a grazing angle comes back
 * with a cell thousands of steps away -- which is not wrong arithmetic, it is
 * an honest answer to a question nobody asked -- and the box that spans it
 * covers the whole map after clipping. One map's worth outside the map in every
 * direction is generous for a corner that is meant to be off the edge, and
 * still refuses the absurd.
 */
function reachable(cell: Cell, grid: MapGrid): boolean {
  const extent = [grid.x, grid.y, grid.z];
  return cell.every((axis, index) => axis >= -extent[index] && axis < extent[index] * 2);
}

/**
 * A box dragged out between two rays, on one layer of cells.
 *
 * The layer is the whole point. A pointer can only ever name a cell that
 * something is *at* -- a surface, or the build plane -- so a far corner read
 * off the scene stops where the thing being boxed in stops: drag past the
 * silhouette of a picture standing in the air, or across a gap in it, and the
 * corner falls through to the ground behind, which is a box around the ground
 * rather than around the picture. An irregular shape makes that fatal rather
 * than untidy, because the corners of the box that contains it are empty *by
 * definition* -- there is no block at the corner of a bounding box, or the
 * shape would not be irregular.
 *
 * So both corners are read from one layer, and the layer is settled once:
 *
 * - A press on a surface settles it there, and nothing moves it again.
 * - A press over nothing has only the build plane to go on, which is a guess at
 *   a height and says nothing about direction. The first surface the drag
 *   crosses that runs a *different* way replaces it, and the press ray is then
 *   re-read on the new layer, so the corner the gesture started from ends up
 *   beside the thing being boxed in rather than under it. A surface running the
 *   same way as the guess is ignored: crossing a floor halfway through a drag
 *   over open ground should not haul the box up to that floor's height.
 *   **Only while the gesture is young**, though -- see `ADOPT_RADIUS`. A drag
 *   with no layer at all is the exception and may take one whenever it finds
 *   one, since until it does it describes nothing.
 * - The lift pushes the far corner off the layer, along the one axis the
 *   pointer cannot reach -- height for a box on the ground, thickness for one
 *   drawn on a wall. That is the whole of the third dimension: two of the three
 *   axes come from the pointer on the layer, and this is the other one, driven
 *   by Page Up and Page Down before release or by the standing box afterwards.
 */
// 中文：在锁定层上拖出区域框。
export class PlaneDrag {
  /** The ray the press was made along, so a layer found later can place the anchor. */
  private readonly press: Ray;
  /** Where the press was on screen, for the radius the layer may still move in. */
  private readonly pressAt: { x: number; y: number } | null;
  /** The map, so an anchor read off a grazing ray can be refused. */
  private readonly grid: MapGrid | null;
  private layer: LayerPlane | null;
  /** Whether the layer is the answer, or a guess a crossed surface may replace. */
  private settled: boolean;
  private start: Cell | null;
  private end: Cell | null;
  private raised = 0;

  constructor(
    press: Ray,
    seed: DragSeed | null,
    pressAt: { x: number; y: number } | null = null,
    grid: MapGrid | null = null,
  ) {
    this.press = press;
    this.pressAt = pressAt;
    this.grid = grid;
    this.layer = seed ? new LayerPlane(seed.cell, seed.normal) : null;
    this.settled = seed?.settled ?? false;
    this.start = seed ? [...seed.cell] : null;
    this.end = seed ? [...seed.cell] : null;
  }

  /** The axis the layer pins, which is the one the lift moves along. */
  get axis(): 0 | 1 | 2 | null { return this.layer?.axis ?? null; }

  /** Whether a surface could still take the layer over. */
  get pending(): boolean { return !this.settled; }

  /** Whether there is no layer yet at all, so the drag describes nothing. */
  get planeless(): boolean { return this.layer === null; }

  get lift(): number { return this.raised; }

  /** The corner the press fixed, once there is a layer to read it on. */
  get anchor(): Cell | null { return this.start ? [...this.start] : null; }

  /** The corner the pointer is at, the lift included. */
  get corner(): Cell | null {
    if (!this.end || !this.layer) return null;
    const cell: Cell = [...this.end];
    cell[this.layer.axis] += this.raised;
    return cell;
  }

  /** What the drag currently covers, or null while it has no layer. */
  get box(): CellBox | null {
    const corner = this.corner;
    return this.start && corner ? cellBox(this.start, corner) : null;
  }

  /**
   * Take the layer from a surface the drag has crossed, if it is still open to
   * one. Answers whether it did, since the anchor moves when it does.
   *
   * Both corners are read again -- the anchor from the press ray, so it lands
   * where the press would have landed had this layer been known then, and the
   * far corner from wherever the pointer goes next. A ray that runs away from
   * the new layer has no anchor to offer, and the guess is better than none.
   *
   * Three refusals, and each one is a way this used to surprise people: a
   * surface running the same way says nothing new; a gesture that has already
   * drawn a rectangle has answered the question this was asking; and an anchor
   * flung past the edge of the world is arithmetic rather than intent. Only the
   * middle one needs to know where the pointer is, and a caller with nothing to
   * say about that gets the old, ungated behaviour.
   */
  adopt(cell: Cell, normal: Vec3Like, pointer: { x: number; y: number } | null = null): boolean {
    if (this.settled) return false;
    const layer = new LayerPlane(cell, normal);
    // A guess that already runs the same way is as good an answer as this one.
    if (this.layer && layer.axis === this.layer.axis) return false;
    // A drag with no layer has nothing to protect and everything to gain: until
    // it finds one it draws no box at all, so it may take one at any distance.
    if (this.layer && !this.withinReach(pointer)) return false;
    const anchor = layer.cellFor(this.press);
    if (!anchor) return false;
    if (this.grid && !reachable(anchor, this.grid)) return false;
    this.layer = layer;
    this.settled = true;
    this.start = anchor;
    this.end = [...anchor];
    return true;
  }

  /** Whether the pointer is still close enough to the press to be re-planed. */
  private withinReach(pointer: { x: number; y: number } | null): boolean {
    if (!pointer || !this.pressAt) return true;
    return Math.hypot(pointer.x - this.pressAt.x, pointer.y - this.pressAt.y) <= ADOPT_RADIUS;
  }

  /** Follow the pointer's ray to a new far corner. Answers whether it moved. */
  track(ray: Ray): boolean {
    if (!this.layer) return false;
    const cell = this.layer.cellFor(ray);
    // A ray that has run away from the layer leaves the corner where it was,
    // rather than dropping the box: the pointer is still somewhere.
    if (!cell || (this.end && cellsEqual(cell, this.end))) return false;
    this.end = cell;
    return true;
  }

  /** Push the far corner off the layer by whole layers. Answers whether it moved. */
  raise(delta: number, limit: number): boolean {
    return this.setLift(this.raised + delta, limit);
  }

  /**
   * Put the far corner exactly this many layers off, for a pointer driving it.
   *
   * Absolute rather than relative, because the pointer says where it *is*: a
   * lift built up out of per-frame deltas would drift away from the hand that
   * is holding it as soon as one of them was rounded or dropped.
   */
  setLift(cells: number, limit: number): boolean {
    const next = Math.max(-limit, Math.min(limit, Math.round(cells)));
    if (next === this.raised) return false;
    this.raised = next;
    return true;
  }
}

/** One press-drag-release with a repeating tool, and the rules it obeys. */
// 中文：单层内的连续描边采样，跳过未移动的指针。
export class Stroke {
  readonly layer: LayerPlane;
  private lastCell: Cell;
  private x: number;
  private y: number;

  constructor(cell: Cell, normal: Vec3Like, pointerX: number, pointerY: number) {
    this.layer = new LayerPlane(cell, normal);
    this.lastCell = [...cell];
    this.x = pointerX;
    this.y = pointerY;
  }

  get axis(): 0 | 1 | 2 { return this.layer.axis; }
  get value(): number { return this.layer.value; }

  /** The cell this ray points at on the locked layer, or null when it misses. */
  cellFor(ray: Ray): Cell | null {
    return this.layer.cellFor(ray);
  }

  /** Whether a cell sits on the locked layer at all. */
  holds(cell: Cell): boolean {
    return this.layer.holds(cell);
  }

  /**
   * Whether the active pointer ray entered another cell on the locked plane.
   *
   * This deliberately remembers only the previous cell, not every cell in the
   * gesture. A downstream brush sampler needs to see a reversal through an old
   * cell so its interpolation endpoint follows the hand; it owns whole-stroke
   * footprint deduplication after that path has been reconstructed. A scene
   * edit changing underneath a still cursor is ignored, but a camera step is a
   * real ray movement and may therefore extend the same held stroke.
   */
  sample(pointerX: number, pointerY: number, cell: Cell, cameraChanged = false): boolean {
    if (pointerX === this.x && pointerY === this.y && !cameraChanged) return false;
    this.x = pointerX;
    this.y = pointerY;
    if (cellsEqual(cell, this.lastCell)) return false;
    this.lastCell = [...cell];
    return true;
  }
}
