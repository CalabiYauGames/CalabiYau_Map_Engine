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
  BufferAttribute,
  BufferGeometry,
  Box3,
  GridHelper,
  Group,
  LineBasicMaterial,
  LineSegments,
  Scene,
  Vector3,
} from "three";
import type { MapGrid } from "../../data/mapGrid";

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

/** The twelve edges of a unit box, as index pairs into its eight corners. */
const BOX_EDGES: readonly (readonly [number, number])[] = [
  [0, 1], [1, 3], [3, 2], [2, 0],
  [4, 5], [5, 7], [7, 6], [6, 4],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

function writeBoxEdges(target: Float32Array, at: number, box: Box3, inflate: number): void {
  const min = [box.min.x - inflate, box.min.y - inflate, box.min.z - inflate];
  const max = [box.max.x + inflate, box.max.y + inflate, box.max.z + inflate];
  const corner = (index: number): [number, number, number] => [
    (index & 1) ? max[0] : min[0],
    (index & 2) ? max[1] : min[1],
    (index & 4) ? max[2] : min[2],
  ];
  let offset = at;
  for (const [a, b] of BOX_EDGES) {
    target.set(corner(a), offset);
    target.set(corner(b), offset + 3);
    offset += 6;
  }
}

function edgeGeometry(boxes: readonly Box3[], inflate: number): BufferGeometry {
  const positions = new Float32Array(boxes.length * BOX_EDGES.length * 6);
  boxes.forEach((box, index) => writeBoxEdges(positions, index * BOX_EDGES.length * 6, box, inflate));
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  return geometry;
}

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
  private plane: GridHelper | null = null;
  private planeCells = 0;
  private planeHeight = Number.NaN;
  private readonly scratch = new Box3();

  constructor(scene: Scene) {
    this.root.visible = false;
    this.root.add(this.hover, this.region, this.selection, this.volume);
    scene.add(this.root);
  }

  setVisible(value: boolean): void {
    this.root.visible = value;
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
  }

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
    this.plane.visible = true;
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
    for (const line of [this.hover, this.region, this.selection, this.volume]) {
      line.geometry.dispose();
      (line.material as LineBasicMaterial).dispose();
    }
    this.root.parent?.remove(this.root);
  }
}
