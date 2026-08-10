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
 * The maths is here rather than in the renderer so it can be tested against a
 * bare `Ray`, which is all it actually needs.
 */

import { Plane, Ray, Vector3 } from "three";
import { cellAt, cellCentre, cellKey, type Cell, type CellBox, type Vec3Like } from "./cells";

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
const SAMPLE_REACH = 1e5;

/** What a drag with the armed tool means. Set by the app, obeyed by the viewport. */
export type EditDragMode = "stroke" | "region" | "select" | "single";

/**
 * A continuous stroke, which acts as it goes.
 *
 * Reported anyway, with nothing in it, because the *gesture* is what the user
 * will expect one press of Ctrl+Z to take back -- not the thirty placements it
 * happened to make on the way.
 */
export interface StrokeDrag {
  kind: "stroke";
}

/** A box being dragged out, to be applied whole when the button comes up. */
export interface RegionDrag {
  kind: "region";
  box: CellBox;
}

/** The selection being dragged somewhere else, in cells. */
export interface MoveDrag {
  kind: "move";
  delta: Cell;
}

export type EditDrag = StrokeDrag | RegionDrag | MoveDrag;

/** What one repeat of a stroke would act on. */
export type StrokeTarget =
  | { kind: "cell"; cell: Cell }
  | { kind: "actor"; id: number };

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

/** One press-drag-release with a repeating tool, and the rules it obeys. */
export class Stroke {
  readonly layer: LayerPlane;
  private readonly cells = new Set<number>();
  private readonly ids = new Set<number>();
  private x: number;
  private y: number;

  constructor(cell: Cell, normal: Vec3Like, pointerX: number, pointerY: number) {
    this.layer = new LayerPlane(cell, normal);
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

  /** Record what the press itself acted on; it needs no permission. */
  took(target: StrokeTarget): void {
    if (target.kind === "cell") this.cells.add(cellKey(target.cell));
    else this.ids.add(target.id);
  }

  /**
   * Whether the stroke may act on `target` now, remembering it when it may.
   *
   * The pointer test is what turns a held click back into one edit: the block a
   * press just placed is under the cursor a frame later, and without this the
   * stroke would happily keep going while the hand stayed perfectly still.
   */
  claim(pointerX: number, pointerY: number, target: StrokeTarget): boolean {
    if (pointerX === this.x && pointerY === this.y) return false;
    if (target.kind === "cell") {
      const key = cellKey(target.cell);
      if (this.cells.has(key)) return false;
      this.cells.add(key);
    } else {
      if (this.ids.has(target.id)) return false;
      this.ids.add(target.id);
    }
    this.x = pointerX;
    this.y = pointerY;
    return true;
  }
}
