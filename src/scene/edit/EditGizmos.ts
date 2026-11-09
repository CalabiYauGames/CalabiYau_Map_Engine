// 中文：编辑器叠加层线框（悬停/选择/画笔/区域/连线）的容器。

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
  Color,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  Points,
  PointsMaterial,
  type Quaternion,
  Scene,
  Vector3,
  type Object3D,
  type PerspectiveCamera,
} from "three";
import type { MapGrid } from "../../data/mapGrid";
import type { BuildPlaneAxis } from "../../editor/buildPlane";
import type { CellBox } from "../../editor/cells";
import type { GizmoHandle, TransformMode } from "../../editor/gizmo";
import type { TransformCapabilities } from "../../editor/actors";
import type { RegionFace } from "../../editor/region";
import { edgeGeometry } from "./boxEdges";
import { RegionGizmo } from "./RegionGizmo";
import { roundBrushGeometry, type RoundBrushOutline } from "./roundBrushGeometry";
import { TransformGizmo } from "./TransformGizmo";

/** What the hovered outline is telling the user is about to happen. */
// 中文：悬停高亮色调，对应即将执行的编辑动作。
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
 * without this. A stable colour follows each pair, while dashes and unequal
 * endpoint markers distinguish it from a group and show main-to-partner
 * direction even where several links cross.
 */
const GROUP_LINK_COLOR = 0x7fd1ff;
const ORPHAN_LINK_COLOR = 0xff5f5f;
/** Okabe-Ito colours: discrete and distinguishable under common colour-vision deficiencies. */
const PAIR_LINK_COLORS = [0x0072b2, 0xe69f00, 0x009e73, 0xcc79a7, 0xd55e00, 0xf0e442] as const;
/** A second, non-colour identity channel for following crossings. */
const PAIR_LINK_PATTERNS = [
  { dash: 0.26, gap: 0.14 },
  { dash: 0.52, gap: 0.22 },
  { dash: 0.82, gap: 0.28 },
] as const;
const PAIR_COLORS = PAIR_LINK_COLORS.map((color) => new Color(color));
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

/** One resolved pair. `key` is the main actor's stable actor ID, not a draw index. */
export interface PairLinkSegment {
  key: number;
  main: readonly [number, number, number];
  child: readonly [number, number, number];
}

/** Flatten an ordered path into independent adjacent line segments. */
export function orderedLinkSegments(points: readonly (readonly [number, number, number])[]): number[] {
  const segments: number[] = [];
  for (let index = 1; index < points.length; index += 1) {
    segments.push(...points[index - 1], ...points[index]);
  }
  return segments;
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

function pairLine(index: number): LineSegments {
  const pattern = PAIR_LINK_PATTERNS[index];
  const line = new LineSegments(
    new BufferGeometry(),
    new LineDashedMaterial({
      vertexColors: true,
      dashSize: pattern.dash,
      gapSize: pattern.gap,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity: 0.96,
    }),
  );
  line.name = `edit-link-pairs-${index}`;
  line.renderOrder = 1001;
  line.visible = false;
  line.frustumCulled = false;
  return line;
}

function pairEndpoints(name: string, size: number): Points {
  const points = new Points(
    new BufferGeometry(),
    new PointsMaterial({
      vertexColors: true,
      size,
      sizeAttenuation: false,
      depthTest: false,
      depthWrite: false,
      transparent: true,
      opacity: 0.96,
    }),
  );
  points.name = name;
  points.renderOrder = 1002;
  points.visible = false;
  points.frustumCulled = false;
  return points;
}

function pairStyle(key: number): number {
  // A pair consumes two sequential actor IDs, so its main normally advances by
  // two. Halving first makes neighbouring pairs walk every style before repeat.
  // The result still stays put when another pair is hidden or removed.
  return Math.floor(Math.abs(key | 0) / 2) % (PAIR_LINK_COLORS.length * PAIR_LINK_PATTERNS.length);
}

// 中文：编辑 gizmo 总入口：所有编辑叠加层都挂在它的 root 下。
export class EditGizmos {
  private readonly root = new Group();
  private readonly hover = outline(HOVER_COLORS.add);
  private readonly brush = outline(HOVER_COLORS.add);
  private readonly region = outline(HOVER_COLORS.add);
  private readonly selection = outline(SELECTION_COLOR);
  private readonly volume = outline(VOLUME_COLOR, 0.45);
  private readonly pairLinks = PAIR_LINK_PATTERNS.map((_, index) => pairLine(index));
  private readonly pairMains = pairEndpoints("edit-link-pair-mains", 10);
  private readonly pairChildren = pairEndpoints("edit-link-pair-children", 6);
  private readonly groupLinks = outline(GROUP_LINK_COLOR, 0.9);
  private readonly orphanLinks = outline(ORPHAN_LINK_COLOR, 0.96);
  /**
   * Every link line and endpoint, under one switch. Each child still sets its
   * own `visible` from whether it has anything to draw; this parent is the
   * viewer's 绑定关系 toggle laid over that.
   */
  private readonly linkRoot = new Group();
  /** The standing region box, which outlives the drag that drew it. */
  private readonly regionBox: RegionGizmo;
  /** The transformer's handles, up whenever a selection is being transformed. */
  private readonly transform: TransformGizmo;
  private readonly buildPlanes: Partial<Record<BuildPlaneAxis, LineSegments>> = {};
  private readonly planeKeys: Partial<Record<BuildPlaneAxis, string>> = {};
  private readonly planeValues: Partial<Record<BuildPlaneAxis, number>> = {};
  /** The viewer's grid switch owns both the ground and working-layer grids. */
  private gridVisible = false;
  private readonly scratch = new Box3();
  private readonly scratchPivot = new Vector3();

  constructor(scene: Scene) {
    this.root.visible = false;
    this.groupLinks.name = "edit-link-groups";
    this.orphanLinks.name = "edit-link-orphans";
    this.linkRoot.name = "edit-links";
    this.linkRoot.add(
      ...this.pairLinks,
      this.groupLinks,
      this.orphanLinks,
      this.pairMains,
      this.pairChildren,
    );
    this.root.add(
      this.hover,
      this.brush,
      this.region,
      this.selection,
      this.volume,
      this.linkRoot,
    );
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

  /** Show or hide every link line and endpoint, whatever they currently hold. */
  setLinksVisible(value: boolean): void {
    this.linkRoot.visible = value;
  }

  get linksVisible(): boolean { return this.linkRoot.visible; }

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
  // 中文：逐帧缩放手柄，使其屏幕尺寸恒定。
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
  // 中文：绘制所有 actor 连接线（成对/分组/孤立三类）。
  setLinks(
    pairs: readonly PairLinkSegment[],
    groups: readonly number[],
    orphans: readonly number[] = [],
  ): void {
    const pairBuckets = this.pairLinks.map(() => ({ positions: [] as number[], colors: [] as number[], distances: [] as number[] }));
    const mainPositions: number[] = [];
    const mainColors: number[] = [];
    const childPositions: number[] = [];
    const childColors: number[] = [];
    const pairCount = pairs.length;

    for (const pair of pairs) {
      const style = pairStyle(pair.key);
      const color = PAIR_COLORS[style % PAIR_COLORS.length];
      const bucket = pairBuckets[Math.floor(style / PAIR_COLORS.length)];
      bucket.positions.push(...pair.main, ...pair.child);
      bucket.colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
      bucket.distances.push(0, Math.hypot(
        pair.child[0] - pair.main[0],
        pair.child[1] - pair.main[1],
        pair.child[2] - pair.main[2],
      ));
      mainPositions.push(...pair.main);
      mainColors.push(color.r, color.g, color.b);
      childPositions.push(...pair.child);
      childColors.push(color.r, color.g, color.b);
    }

    this.pairLinks.forEach((line, index) => {
      const bucket = pairBuckets[index];
      line.geometry.dispose();
      const geometry = new BufferGeometry();
      if (bucket.positions.length > 0) {
        geometry.setAttribute("position", new Float32BufferAttribute(bucket.positions, 3));
        geometry.setAttribute("color", new Float32BufferAttribute(bucket.colors, 3));
        // Each independent segment starts its pattern at zero. Three's helper
        // accumulates across LineSegments, so deleting an earlier pair would
        // otherwise shift every later pair's dash phase.
        geometry.setAttribute("lineDistance", new Float32BufferAttribute(bucket.distances, 1));
      }
      line.geometry = geometry;
      line.visible = bucket.positions.length > 0;
    });

    for (const [points, positions, colors] of [
      [this.pairMains, mainPositions, mainColors],
      [this.pairChildren, childPositions, childColors],
    ] as const) {
      points.geometry.dispose();
      const geometry = new BufferGeometry();
      if (pairCount > 0) {
        geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
        geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
      }
      points.geometry = geometry;
      points.visible = pairCount > 0;
    }

    for (const [line, segments] of [
      [this.groupLinks, groups],
      [this.orphanLinks, orphans],
    ] as const) {
      line.geometry.dispose();
      const geometry = new BufferGeometry();
      const length = segments.length - (segments.length % 6);
      if (length >= 6) {
        geometry.setAttribute("position", new Float32BufferAttribute(Array.from(segments.slice(0, length)), 3));
      }
      line.geometry = geometry;
      line.visible = length >= 6;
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

  /** Outline every cell in a multi-cell brush footprint. */
  setBrush(boxes: readonly Box3[], tone: HoverTone): void {
    this.brush.geometry.dispose();
    if (boxes.length === 0) {
      this.brush.geometry = new BufferGeometry();
      this.brush.visible = false;
      return;
    }
    this.brush.geometry = edgeGeometry(boxes, OUTLINE_INFLATE * 2);
    (this.brush.material as LineBasicMaterial).color.setHex(HOVER_COLORS[tone]);
    this.brush.visible = true;
  }

  /** Draw a bounded disk or sphere when per-cell outlines would be too costly. */
  setRoundBrush(outline: RoundBrushOutline, tone: HoverTone): void {
    this.brush.geometry.dispose();
    this.brush.geometry = roundBrushGeometry(outline);
    (this.brush.material as LineBasicMaterial).color.setHex(HOVER_COLORS[tone]);
    this.brush.visible = this.brush.geometry.getAttribute("position").count > 0;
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
  setTransform(origin: readonly [number, number, number] | null, mode: TransformMode, capabilities?: TransformCapabilities): void {
    this.transform.set(origin, mode, capabilities);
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

  // 中文：绘制建造平面网格线框（挖空相应单元格）。
  setBuildPlanes(
    grid: MapGrid | null,
    values: Readonly<Record<BuildPlaneAxis, number>>,
  ): void {
    if (!grid) {
      for (const plane of Object.values(this.buildPlanes)) if (plane) plane.visible = false;
      return;
    }

    for (const axis of [0, 2] as const) {
      const key = axis === 0 ? `x:${grid.y}:${grid.z}` : `z:${grid.x}:${grid.y}`;
      let plane = this.buildPlanes[axis];
      if (!plane || this.planeKeys[axis] !== key) {
        this.disposePlane(axis);
        // Each limiter is an exact map-sized rectangle. Besides avoiding excess
        // grid outside a non-square map, matching geometry makes the two
        // simultaneously usable surfaces carry equal visual weight.
        const positions: number[] = [];
        if (axis === 0) {
          for (let height = 0; height <= grid.z; height += 1) {
            positions.push(0, height, -grid.y, 0, height, 0);
          }
          for (let depth = 0; depth <= grid.y; depth += 1) {
            positions.push(0, 0, -depth, 0, grid.z, -depth);
          }
        } else {
          for (let x = 0; x <= grid.x; x += 1) {
            positions.push(-x, 0, -grid.y, -x, 0, 0);
          }
          for (let depth = 0; depth <= grid.y; depth += 1) {
            positions.push(-grid.x, 0, -depth, 0, 0, -depth);
          }
        }
        const geometry = new BufferGeometry();
        geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
        plane = new LineSegments(geometry, new LineBasicMaterial({ color: 0x3d7773 }));
        plane.frustumCulled = false;
        plane.name = axis === 0 ? "edit-build-plane-x" : "edit-build-plane-z";
        this.buildPlanes[axis] = plane;
        this.planeKeys[axis] = key;
        this.root.add(plane);
        this.planeValues[axis] = Number.NaN;
      }
      for (const material of Array.isArray(plane.material) ? plane.material : [plane.material]) {
        material.transparent = true;
        material.opacity = 0.32;
      }
      const value = values[axis];
      if (this.planeValues[axis] !== value) {
        if (axis === 0) plane.position.set(-value, 0, 0);
        else plane.position.set(0, value, 0);
        this.planeValues[axis] = value;
      }
      plane.visible = this.gridVisible;
    }
  }

  /** Match the editing plane to the same switch as the viewer's ground grid. */
  setGridVisible(value: boolean): void {
    this.gridVisible = value;
    for (const plane of Object.values(this.buildPlanes)) if (plane) plane.visible = value;
  }

  private disposePlane(axis: BuildPlaneAxis): void {
    const plane = this.buildPlanes[axis];
    if (!plane) return;
    this.root.remove(plane);
    plane.geometry.dispose();
    const materials = Array.isArray(plane.material) ? plane.material : [plane.material];
    for (const material of materials) material.dispose();
    delete this.buildPlanes[axis];
    delete this.planeKeys[axis];
    delete this.planeValues[axis];
  }

  dispose(): void {
    this.disposePlane(0);
    this.disposePlane(2);
    this.regionBox.dispose();
    this.transform.dispose();
    for (const line of [this.hover, this.brush, this.region, this.selection, this.volume, ...this.pairLinks, this.groupLinks, this.orphanLinks]) {
      line.geometry.dispose();
      (line.material as LineBasicMaterial).dispose();
    }
    for (const points of [this.pairMains, this.pairChildren]) {
      points.geometry.dispose();
      (points.material as PointsMaterial).dispose();
    }
    this.root.parent?.remove(this.root);
  }
}
