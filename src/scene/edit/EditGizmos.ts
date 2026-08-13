/**
 * The furniture an editor needs on top of the map: what the pointer is over,
 * what is selected, where a click with no surface under it will land, and where
 * the buildable volume ends.
 *
 * All of it is line work drawn with depth testing off, so it reads through the
 * blocks it describes -- an outline you can only see when nothing is in front
 * of it is useless the moment you are building inside a structure.
 */

import {
  BufferGeometry,
  Box3,
  Float32BufferAttribute,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineSegments,
  type Quaternion,
  Scene,
  Vector3,
  type Object3D,
  type PerspectiveCamera,
} from "three";
import type { MapGrid } from "../../data/mapGrid";
import type { CellBox } from "../../editor/cells";
import type { GizmoHandle, TransformMode } from "../../editor/gizmo";
import type { RegionFace } from "../../editor/region";
import { edgeGeometry } from "./boxEdges";
import { RegionGizmo } from "./RegionGizmo";
import { TransformGizmo } from "./TransformGizmo";

/** What the hovered outline is telling the user is about to happen. */
export type HoverTone = "add" | "remove" | "paint" | "select";

const HOVER_COLORS: Record<HoverTone, number> = {
  add: 0x6fe3c2,
  remove: 0xff6b6b,
  paint: 0xffd166,
  select: 0x8ecbff,
};

const SELECTION_COLOR = 0xffd166;
const VOLUME_COLOR = 0x3c7f8a;
/**
 * The line drawn between connected actors.
 *
 * A 传送门's two halves can be at opposite ends of the map and look identical
 * to every other prefab, so which exit belongs to which entrance is invisible
 * without this. Pairs and groups are told apart by colour rather than by style:
 * a dashed line needs its own material and a `computeLineDistances` pass, for a
 * distinction the panel already spells out in words.
 */
const PAIR_LINK_COLOR = 0xc792ea;
const GROUP_LINK_COLOR = 0x7fd1ff;
/** A hair outside the geometry, so an outline is not z-fighting its own faces. */
const OUTLINE_INFLATE = 0.012;

/**
 * How many selected actors get their own outline.
 *
 * A box is 24 vertices, so a few hundred is nothing; a box-select over a whole
 * floor is tens of thousands and the outline becomes a solid block of colour
 * that says less than one box around the lot. Past the cap the selection is
 * drawn as its own bounding box instead, which is the honest summary.
 */
const OUTLINE_LIMIT = 400;

function outline(color: number, opacity = 1): LineSegments {
  const line = new LineSegments(
    new BufferGeometry(),
    new LineBasicMaterial({ color, depthTest: false, transparent: opacity < 1, opacity }),
  );
  line.renderOrder = 1001;
  line.visible = false;
  line.frustumCulled = false;
  return line;
}

export class EditGizmos {
  private readonly root = new Group();
  private readonly hover = outline(HOVER_COLORS.add);
  private readonly region = outline(HOVER_COLORS.add);
  private readonly selection = outline(SELECTION_COLOR);
  private readonly volume = outline(VOLUME_COLOR, 0.45);
  private readonly pairLinks = outline(PAIR_LINK_COLOR, 0.9);
  private readonly groupLinks = outline(GROUP_LINK_COLOR, 0.9);
  /** The standing region box, which outlives the drag that drew it. */
  private readonly regionBox: RegionGizmo;
  /** The transformer's handles, up whenever a selection is being transformed. */
  private readonly transform: TransformGizmo;
  private plane: GridHelper | null = null;
  private planeCells = 0;
  private planeHeight = Number.NaN;
  /** The viewer's grid switch owns both the ground and working-layer grids. */
  private gridVisible = false;
  private readonly scratch = new Box3();
  private readonly scratchPivot = new Vector3();

  constructor(scene: Scene) {
    this.root.visible = false;
    this.root.add(this.hover, this.region, this.selection, this.volume, this.pairLinks, this.groupLinks);
    scene.add(this.root);
    // Its own child of the scene rather than of `root`: the box is the one
    // gizmo that has to keep its depth relationship with the map, and `root`
    // exists to be switched off wholesale with edit mode -- which `setVisible`
    // below does to this too.
    this.regionBox = new RegionGizmo(scene);
    // And the transformer for the same reason: it is scaled per frame against
    // the camera, so it cannot ride a group whose own scale is one.
    this.transform = new TransformGizmo(scene);
  }

  setVisible(value: boolean): void {
    this.root.visible = value;
    this.transform.setVisible(value);
    if (!value) {
      this.regionBox.set(null, null, null);
      this.transform.set(null, "translate");
    }
  }

  /* ---- the standing region box ------------------------------------------ */

  /** Draw the box, saying which face is armed and which one is under the pointer. */
  setRegionBox(box: CellBox | null, active: RegionFace | null, hovered: RegionFace | null, handles = true): void {
    this.regionBox.set(box, active, hovered, handles);
  }

  /** The handles, for a press to pick against. */
  get regionHandles(): Object3D[] { return this.regionBox.handleTargets; }
  /** The box's volume, for asking whether the pointer is over it at all. */
  get regionVolume(): Object3D | null { return this.regionBox.volumeTarget; }
  regionFaceOf(object: Object3D | null | undefined): RegionFace | null { return this.regionBox.faceOf(object); }
  /** Per frame: keep the handles and the numbers the same size on screen. */
  faceCamera(camera: PerspectiveCamera, viewportHeight: number): void {
    this.regionBox.faceCamera(camera, viewportHeight);
    this.transform.faceCamera(camera, viewportHeight);
  }

  /**
   * Draw a line between every connected actor and what it is connected to.
   *
   * Scene-space endpoints, given whole rather than derived here: the model
   * knows an actor's position and this does not, and recomputing it would mean
   * teaching the gizmo layer about cells and transform modes for no gain.
   */
  setLinks(pairs: readonly number[], groups: readonly number[]): void {
    for (const [line, points] of [[this.pairLinks, pairs], [this.groupLinks, groups]] as const) {
      line.geometry.dispose();
      const geometry = new BufferGeometry();
      if (points.length >= 6) geometry.setAttribute("position", new Float32BufferAttribute(Array.from(points), 3));
      line.geometry = geometry;
      line.visible = points.length >= 6;
    }
  }

  /** Outline one box, in the colour of whatever the armed tool would do. */
  setHover(box: Box3 | null, tone: HoverTone): void {
    if (!box) {
      this.hover.visible = false;
      return;
    }
    this.hover.geometry.dispose();
    this.hover.geometry = edgeGeometry([box], OUTLINE_INFLATE);
    (this.hover.material as LineBasicMaterial).color.setHex(HOVER_COLORS[tone]);
    this.hover.visible = true;
  }

  /**
   * Outline the box a drag has got to, or the one a paste would land in.
   *
   * Its own line rather than the hovered one because the two say different
   * things and are wanted at the same time: the region is what is about to
   * happen, and it is drawn a whole cell outside itself so that the blocks
   * standing at its edges do not hide it.
   */
  setRegion(box: Box3 | null, tone: HoverTone): void {
    if (!box) {
      this.region.visible = false;
      return;
    }
    this.region.geometry.dispose();
    this.region.geometry = edgeGeometry([box], OUTLINE_INFLATE * 3);
    (this.region.material as LineBasicMaterial).color.setHex(HOVER_COLORS[tone]);
    this.region.visible = true;
  }

  setSelection(boxes: readonly Box3[]): void {
    this.selection.geometry.dispose();
    if (boxes.length === 0) {
      this.selection.geometry = new BufferGeometry();
      this.selection.visible = false;
      return;
    }
    if (boxes.length > OUTLINE_LIMIT) {
      this.scratch.makeEmpty();
      for (const box of boxes) this.scratch.union(box);
      this.selection.geometry = edgeGeometry([this.scratch], OUTLINE_INFLATE);
    } else {
      this.selection.geometry = edgeGeometry(boxes, OUTLINE_INFLATE);
    }
    this.selection.visible = true;
  }

  /**
   * Shift the selection outline without rebuilding it.
   *
   * This is the whole preview for dragging a selection somewhere else: the
   * outline is already the right shape, so moving it costs one vector rather
   * than a rebuild of a hundred thousand boxes, and the blocks themselves are
   * not touched until the button comes up -- which is what makes the move one
   * entry in the undo stack instead of one per frame.
   */
  setSelectionOffset(x: number, y: number, z: number): void {
    this.selection.position.set(x, y, z);
    this.selection.quaternion.identity();
    this.selection.scale.setScalar(1);
  }

  /**
   * Preview a turn or a scale of the selection, about a pivot.
   *
   * The same trick as the offset above, one step further: an outline built in
   * world space can be turned and stretched about any point by giving the whole
   * line object a transform, so a ring dragged through half a revolution costs
   * three numbers a frame rather than a rebuild of every box in the selection.
   *
   * three composes an object as `T(position) · R · S`, and what is wanted here
   * is `T(p) · R · S · T(-p)`. Since a linear `A` commutes past a translation
   * as `A · T(v) = T(A v) · A`, that is `T(p - A p) · R · S` -- so the pivot
   * work all lands in the position and the rest is passed straight through.
   */
  setSelectionPreview(
    pivot: readonly [number, number, number],
    quaternion: Quaternion,
    scale: readonly [number, number, number],
  ): void {
    this.scratchPivot.set(pivot[0] * scale[0], pivot[1] * scale[1], pivot[2] * scale[2]).applyQuaternion(quaternion);
    this.selection.position.set(
      pivot[0] - this.scratchPivot.x,
      pivot[1] - this.scratchPivot.y,
      pivot[2] - this.scratchPivot.z,
    );
    this.selection.quaternion.copy(quaternion);
    this.selection.scale.set(scale[0], scale[1], scale[2]);
  }

  /* ---- the transformer --------------------------------------------------- */

  /** Stand the transformer at a point in the scene, or take it away. */
  setTransform(origin: readonly [number, number, number] | null, mode: TransformMode): void {
    this.transform.set(origin, mode);
  }

  setTransformHighlight(hovered: GizmoHandle | null, held: GizmoHandle | null): void {
    this.transform.setHighlight(hovered, held);
  }

  /** The transformer's handles, for a press to pick against. */
  get transformHandles(): Object3D[] { return this.transform.handleTargets; }
  transformHandleOf(object: Object3D | null | undefined): GizmoHandle | null {
    return this.transform.handleOf(object);
  }
  get transformOrigin(): Vector3 { return this.transform.origin; }

  /**
   * Show where the map ends, and which layer a click into thin air lands on.
   *
   * The grid runs negative along the scene's X and Z -- cell indices grow as
   * the scene coordinate shrinks -- so the volume is the box from `-size` to
   * zero on both, which is also why the plane is centred on half of that.
   */
  setVolume(grid: MapGrid | null): void {
    if (!grid) {
      this.volume.visible = false;
      return;
    }
    this.volume.geometry.dispose();
    this.volume.geometry = edgeGeometry([new Box3(new Vector3(-grid.x, 0, -grid.y), new Vector3(0, grid.z, 0))], 0);
    this.volume.visible = true;
  }

  setBuildPlane(grid: MapGrid | null, height: number): void {
    if (!grid) {
      if (this.plane) this.plane.visible = false;
      return;
    }
    const cells = Math.max(grid.x, grid.y);
    if (!this.plane || this.planeCells !== cells) {
      this.disposePlane();
      // Two greys rather than the viewer's grid colours: this one has to read
      // as a working surface hovering inside the map, not as the ground.
      this.plane = new GridHelper(cells, cells, 0x4d8f88, 0x2c4a4d);
      (this.plane.material as LineBasicMaterial).transparent = true;
      (this.plane.material as LineBasicMaterial).opacity = 0.42;
      this.plane.frustumCulled = false;
      this.planeCells = cells;
      this.root.add(this.plane);
      this.planeHeight = Number.NaN;
    }
    if (this.planeHeight !== height) {
      this.plane.position.set(-grid.x / 2, height, -grid.y / 2);
      this.planeHeight = height;
    }
    // Changing layer or rebuilding for another map must not override the
    // viewer's grid switch. This used to force the plane back on, most visibly
    // when the build layer returned to zero over a hidden ground grid.
    this.plane.visible = this.gridVisible;
  }

  /** Match the editing plane to the same switch as the viewer's ground grid. */
  setGridVisible(value: boolean): void {
    this.gridVisible = value;
    if (this.plane) this.plane.visible = value;
  }

  private disposePlane(): void {
    if (!this.plane) return;
    this.root.remove(this.plane);
    this.plane.geometry.dispose();
    const materials = Array.isArray(this.plane.material) ? this.plane.material : [this.plane.material];
    for (const material of materials) material.dispose();
    this.plane = null;
  }

  dispose(): void {
    this.disposePlane();
    this.regionBox.dispose();
    this.transform.dispose();
    for (const line of [this.hover, this.region, this.selection, this.volume]) {
      line.geometry.dispose();
      (line.material as LineBasicMaterial).dispose();
    }
    this.root.parent?.remove(this.root);
  }
}
