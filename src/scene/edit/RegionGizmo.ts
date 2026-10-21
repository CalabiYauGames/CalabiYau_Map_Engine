// 中文：可拖拽区域盒：淡体积 + 棱线 + 六个面手柄 + 轴向尺寸标签。

/**
 * The standing region box: a volume of cells you can take hold of.
 *
 * What a builder has to be able to read off this thing, at a glance and from
 * any angle, is that it is a *solid* -- how deep it goes, and which way. A
 * wireframe cannot say that: twelve lines with nothing between them read as a
 * flat rectangle exactly when the box is seen close to edge-on, which is most
 * of the time. So there are four layers here and each answers a different
 * question.
 *
 *  - A very faint volume, depth-tested like ordinary geometry, so the box sits
 *    *in* the map rather than floating over the picture of it. This is the one
 *    that says "solid".
 *  - The twelve edges, depth test off, so a box you have walked inside or built
 *    over is still findable. (Line width is not portable in WebGL, so weight
 *    has to come from colour rather than from thickness.)
 *  - Six handles, one per face, coloured by the axis they run along and drawn
 *    at a constant size on screen -- a handle that shrinks with distance is a
 *    handle you cannot grab from across a map.
 *  - Three numbers, one per axis, on whichever edges are facing the camera.
 *
 * Everything that decides *where* these go is in `editor/region.ts`; this file
 * only draws what that says.
 */

import {
  Box3,
  BoxGeometry,
  CanvasTexture,
  DoubleSide,
  Group,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  type PerspectiveCamera,
  Scene,
  Sprite,
  SpriteMaterial,
  SRGBColorSpace,
} from "three";
import { boxBounds, boxSize, boxesEqual, type CellBox } from "../../editor/cells";
import { CELL_DIRECTION } from "../../editor/drag";
import { boxCentre, faceAnchor, facesEqual, type RegionFace } from "../../editor/region";
import { edgeGeometry } from "./boxEdges";

/** The six faces, in the order the handles are held in. */
const FACES: readonly RegionFace[] = [
  { axis: 0, side: 0 }, { axis: 0, side: 1 },
  { axis: 1, side: 0 }, { axis: 1, side: 1 },
  { axis: 2, side: 0 }, { axis: 2, side: 1 },
];

/**
 * A handle's colour, by the cell axis it pushes along.
 *
 * Keyed to the scene axis each one actually runs along, so they agree with the
 * axes helper already in the viewport: cell X is the scene's X (red), cell Y is
 * its Z (blue), and the cell's height is its Y (green).
 */
const HANDLE_COLORS = [0xe0705f, 0x6f9fe0, 0x74d68a];
/** The same three, lightened, for the face the wheel and Page Up are driving. */
const HANDLE_ACTIVE = [0xffb3a6, 0xbcd8ff, 0xbdf2c9];
const HANDLE_HOVER = 0xffffff;

const EDGE_COLOR = 0x8ef0dc;
const VOLUME_COLOR = 0x5fd8bd;
const VOLUME_OPACITY = 0.09;
/** A hair outside the cells, so the edges are not fighting the blocks in them. */
const EDGE_INFLATE = 0.035;

/** How large a handle is drawn, in pixels of viewport height. */
const HANDLE_PIXELS = 13;
/** And the same for the axis labels, whose texture is twice as wide as it is high. */
const LABEL_PIXELS = 17;
/** A floor on both, so a box right against the camera does not swallow the screen. */
const MIN_SCREEN_SCALE = 0.02;
const MAX_SCREEN_SCALE = 6;

function labelTexture(text: string): CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 128;
  canvas.height = 64;
  const context = canvas.getContext("2d");
  if (context) {
    context.font = "600 40px 'Cascadia Mono', Consolas, monospace";
    context.textAlign = "center";
    context.textBaseline = "middle";
    // Outlined rather than boxed: the number has to stay readable against a
    // white wall and against the sky, and a plate behind it would hide the map.
    context.lineWidth = 7;
    context.lineJoin = "round";
    context.strokeStyle = "rgba(5, 12, 14, 0.85)";
    context.strokeText(text, 64, 34);
    context.fillStyle = "#e4fbf4";
    context.fillText(text, 64, 34);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

// 中文：区域盒 gizmo，手柄支持拾取与拖拽。
export class RegionGizmo {
  private readonly root = new Group();
  private readonly volume: Mesh;
  private readonly edges: LineSegments;
  private readonly handles: Mesh[] = [];
  private readonly labels: Sprite[] = [];
  /** The number each label is currently showing, so a texture is rebuilt once. */
  private readonly labelled: [number, number, number] = [0, 0, 0];
  private readonly handleGeometry = new BoxGeometry(1, 1, 1);
  private readonly scratch = new Box3();
  private box: CellBox | null = null;
  private active: RegionFace | null = null;
  private hovered: RegionFace | null = null;
  private handlesVisible = true;

  constructor(scene: Scene) {
    this.root.visible = false;
    this.volume = new Mesh(
      new BoxGeometry(1, 1, 1),
      new MeshBasicMaterial({
        color: VOLUME_COLOR,
        transparent: true,
        opacity: VOLUME_OPACITY,
        // Written into the depth buffer it would hide the blocks inside itself;
        // depth-*tested* it is correctly hidden by the ones in front of it.
        depthWrite: false,
        side: DoubleSide,
      }),
    );
    this.volume.renderOrder = 999;
    this.volume.frustumCulled = false;
    this.edges = new LineSegments(
      edgeGeometry([], 0),
      new LineBasicMaterial({ color: EDGE_COLOR, depthTest: false }),
    );
    this.edges.renderOrder = 1002;
    this.edges.frustumCulled = false;
    this.root.add(this.volume, this.edges);
    for (const face of FACES) {
      const handle = new Mesh(
        this.handleGeometry,
        new MeshBasicMaterial({ color: HANDLE_COLORS[face.axis], depthTest: false }),
      );
      handle.renderOrder = 1003;
      handle.frustumCulled = false;
      handle.userData.regionFace = face;
      this.handles.push(handle);
      this.root.add(handle);
    }
    for (let axis = 0; axis < 3; axis += 1) {
      const label = new Sprite(new SpriteMaterial({ map: labelTexture("0"), depthTest: false, transparent: true }));
      label.renderOrder = 1004;
      label.frustumCulled = false;
      this.labels.push(label);
      this.root.add(label);
    }
    scene.add(this.root);
  }

  /**
   * The handles, for a press to pick against.
   *
   * Empty whenever they are not being drawn, and that is not belt and braces:
   * `Raycaster` does not consult `visible`, so a hidden handle left in this list
   * would still be grabbable -- and while a box is being dragged out they are
   * all hidden and standing wherever the box was before it.
   */
  get handleTargets(): Object3D[] {
    return this.box && this.root.visible && this.handlesVisible ? this.handles : [];
  }
  /** The volume, for asking whether the pointer is over the box at all. */
  get volumeTarget(): Object3D | null {
    return this.box && this.root.visible ? this.volume : null;
  }

  /** Which face a picked object belongs to, if it is a handle at all. */
  faceOf(object: Object3D | null | undefined): RegionFace | null {
    const face = object?.userData?.regionFace as RegionFace | undefined;
    return face ?? null;
  }

  /**
   * Adopt a box, and which of its faces are spoken for.
   *
   * `handles` goes false while a box is still being dragged out: six grab
   * targets around a rectangle that is still following the pointer are noise,
   * and there is nothing to grab them with anyway.
   */
  // 中文：设置区域盒与高亮面；handles 为 false 时隐藏手柄。
  set(box: CellBox | null, active: RegionFace | null, hovered: RegionFace | null, handles = true): void {
    const moved = box === null || this.box === null ? box !== this.box : !boxesEqual(box, this.box);
    this.box = box === null ? null : { min: [...box.min], max: [...box.max] };
    this.active = active;
    this.hovered = hovered;
    this.handlesVisible = handles;
    if (!box) {
      this.root.visible = false;
      return;
    }
    this.root.visible = true;
    if (moved) this.rebuild(box);
    for (const handle of this.handles) handle.visible = handles;
    for (const label of this.labels) label.visible = handles;
    this.paintHandles();
  }

  private rebuild(box: CellBox): void {
    const bounds = boxBounds(box);
    this.scratch.min.set(bounds.min[0], bounds.min[1], bounds.min[2]);
    this.scratch.max.set(bounds.max[0], bounds.max[1], bounds.max[2]);
    this.edges.geometry.dispose();
    this.edges.geometry = edgeGeometry([this.scratch], EDGE_INFLATE);
    const size = boxSize(box);
    const centre = boxCentre(box);
    this.volume.position.set(centre[0], centre[1], centre[2]);
    // One cell is one metre, and the cell axes are the scene's own three in a
    // different order: the cell's height is the scene's Y, and its Y is the
    // scene's Z.
    this.volume.scale.set(size[0], size[2], size[1]);
    this.handles.forEach((handle, index) => {
      const anchor = faceAnchor(box, FACES[index]);
      handle.position.set(anchor[0], anchor[1], anchor[2]);
    });
    for (let axis = 0; axis < 3; axis += 1) {
      if (this.labelled[axis] === size[axis]) continue;
      this.labelled[axis] = size[axis];
      const material = this.labels[axis].material as SpriteMaterial;
      material.map?.dispose();
      material.map = labelTexture(String(size[axis]));
      material.needsUpdate = true;
    }
  }

  private paintHandles(): void {
    this.handles.forEach((handle, index) => {
      const face = FACES[index];
      const material = handle.material as MeshBasicMaterial;
      const color = facesEqual(face, this.hovered)
        ? HANDLE_HOVER
        : facesEqual(face, this.active) ? HANDLE_ACTIVE[face.axis] : HANDLE_COLORS[face.axis];
      material.color.setHex(color);
    });
  }

  /**
   * Keep the handles and the numbers the same size on screen, and the numbers
   * on the edges facing the camera.
   *
   * Called once a frame from the render loop. The scale is the one the
   * projection would apply anyway, read backwards: a metre at distance `d`
   * covers `viewportHeight / (2 d tan(fov/2))` pixels, so a handle wanting
   * `HANDLE_PIXELS` of them is that many metres across.
   */
  // 中文：按距离缩放，使手柄/标签在屏幕上的像素尺寸恒定。
  faceCamera(camera: PerspectiveCamera, viewportHeight: number): void {
    const box = this.box;
    if (!box || !this.root.visible) return;
    if (this.handlesVisible) this.scaleToScreen(camera, viewportHeight);
    // Settled here rather than left to the renderer, because the handles are
    // *picked* before the frame is drawn: `updateHover` raycasts on its way
    // into the frame, and matrices a render has not caught up with would put a
    // handle's grab target one frame behind where it is drawn.
    this.root.updateMatrixWorld(true);
  }

  private scaleToScreen(camera: PerspectiveCamera, viewportHeight: number): void {
    const box = this.box;
    if (!box) return;
    const perPixel = 2 * Math.tan(camera.fov * Math.PI / 360) / Math.max(viewportHeight, 1);
    const clamp = (value: number) => Math.min(MAX_SCREEN_SCALE, Math.max(MIN_SCREEN_SCALE, value));
    for (const handle of this.handles) {
      const scale = clamp(camera.position.distanceTo(handle.position) * perPixel * HANDLE_PIXELS);
      handle.scale.setScalar(scale);
    }
    const centre = boxCentre(box);
    const size = boxSize(box);
    for (let axis = 0; axis < 3; axis += 1) {
      const label = this.labels[axis];
      const position: [number, number, number] = [...centre];
      // Out to the corner nearest the eye on the other two axes, so the number
      // sits on an edge that is actually in view rather than behind the box.
      for (const other of [0, 1, 2] as const) {
        if (other === axis) continue;
        const direction = CELL_DIRECTION[other];
        const towards = (camera.position.x - centre[0]) * direction[0]
          + (camera.position.y - centre[1]) * direction[1]
          + (camera.position.z - centre[2]) * direction[2];
        const half = (size[other] / 2) * (towards >= 0 ? 1 : -1);
        position[0] += direction[0] * half;
        position[1] += direction[1] * half;
        position[2] += direction[2] * half;
      }
      label.position.set(position[0], position[1], position[2]);
      const scale = clamp(camera.position.distanceTo(label.position) * perPixel * LABEL_PIXELS);
      label.scale.set(scale * 2, scale, 1);
    }
  }

  dispose(): void {
    this.edges.geometry.dispose();
    (this.edges.material as LineBasicMaterial).dispose();
    this.volume.geometry.dispose();
    (this.volume.material as MeshBasicMaterial).dispose();
    for (const handle of this.handles) (handle.material as MeshBasicMaterial).dispose();
    this.handleGeometry.dispose();
    for (const label of this.labels) {
      const material = label.material as SpriteMaterial;
      material.map?.dispose();
      material.dispose();
    }
    this.root.parent?.remove(this.root);
  }
}
