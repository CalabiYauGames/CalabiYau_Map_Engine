// 中文：变换 gizmo：平移箭头/旋转圆环/缩放手柄三套形态。

/**
 * The transformer: a set of handles standing at the selection's centre.
 *
 * Built the same way `RegionGizmo` is, and for the same reasons -- constant
 * size on screen so a handle can be grabbed from across a map, depth test off
 * so it is findable inside a structure, and its matrices settled before the
 * frame is drawn because the handles are *picked* on the way into it.
 *
 * What is drawn depends on the mode, because three sets of handles at one point
 * is a knot nobody can aim at:
 *
 *  - **move**: three arrows along the scene's axes, plus three quads for the
 *    planes between them. The quads are what make "slide it along the floor" one
 *    drag instead of two.
 *  - **turn**: three rings, each about one axis.
 *  - **scale**: three arms ending in boxes, plus a box at the centre for all
 *    three at once.
 *
 * The geometry is deliberately plain -- cylinders, cones, boxes and torus rings
 * from three's own primitives. A transformer is furniture; what it has to be is
 * unmistakable and grabbable, not pretty.
 */

import {
  BoxGeometry,
  BufferGeometry,
  ConeGeometry,
  CylinderGeometry,
  DoubleSide,
  Group,
  Mesh,
  MeshBasicMaterial,
  type Object3D,
  type PerspectiveCamera,
  PlaneGeometry,
  Scene,
  TorusGeometry,
  Vector3,
} from "three";
import {
  AXIS_ACTIVE,
  AXIS_COLORS,
  GIZMO_AXES,
  HANDLE_HOVER,
  handlesEqual,
  type GizmoHandle,
  type TransformMode,
} from "../../editor/gizmo";
import type { TransformCapabilities } from "../../editor/actors";

/** How large the whole gizmo is drawn, in pixels of viewport height. */
const GIZMO_PIXELS = 92;
/** A floor and a ceiling, so a selection right against the camera behaves. */
const MIN_SCREEN_SCALE = 0.06;
const MAX_SCREEN_SCALE = 40;

/** Where each part sits along its arm, as a fraction of the gizmo's radius. */
const ARM_LENGTH = 1;
const ARM_THICKNESS = 0.022;
const TIP_LENGTH = 0.22;
const TIP_RADIUS = 0.075;
const BOX_SIZE = 0.13;
const PLANE_SIZE = 0.26;
const PLANE_OFFSET = 0.42;
const RING_RADIUS = 0.86;
const RING_THICKNESS = 0.022;

/** Rotations that stand a Y-up primitive along each scene axis. */
const AXIS_EULER: readonly [number, number, number][] = [
  [0, 0, -Math.PI / 2],
  [0, 0, 0],
  [Math.PI / 2, 0, 0],
];

interface Part {
  handle: GizmoHandle;
  mesh: Mesh;
  /** Which colour table entry it takes, or -1 for the uniform handle's white. */
  axis: number;
}

// 中文：变换手柄控制器，按模式切换显示并保持屏幕尺寸恒定。
export class TransformGizmo {
  private readonly root = new Group();
  /** One group per mode, so switching mode is a visibility flip. */
  private readonly groups: Record<TransformMode, Group> = {
    translate: new Group(),
    rotate: new Group(),
    scale: new Group(),
  };
  private readonly parts: Part[] = [];
  private readonly geometries: BufferGeometry[] = [];
  private mode: TransformMode = "translate";
  private hovered: GizmoHandle | null = null;
  private held: GizmoHandle | null = null;
  private placed = false;
  private capabilities: TransformCapabilities = { rotateAxes: [true, true, true], scale: true };

  constructor(scene: Scene) {
    this.root.visible = false;
    for (const group of Object.values(this.groups)) this.root.add(group);
    this.buildTranslate();
    this.buildRotate();
    this.buildScale();
    this.applyMode();
    scene.add(this.root);
  }

  /* ---- building ---------------------------------------------------------- */

  private track(geometry: BufferGeometry): BufferGeometry {
    this.geometries.push(geometry);
    return geometry;
  }

  private add(group: Group, geometry: BufferGeometry, handle: GizmoHandle, axis: number, opacity = 1): Mesh {
    const mesh = new Mesh(geometry, new MeshBasicMaterial({
      color: axis < 0 ? HANDLE_HOVER : AXIS_COLORS[axis],
      depthTest: false,
      transparent: opacity < 1,
      opacity,
      side: DoubleSide,
    }));
    mesh.renderOrder = 1005;
    mesh.frustumCulled = false;
    mesh.userData.gizmoHandle = handle;
    group.add(mesh);
    this.parts.push({ handle, mesh, axis });
    return mesh;
  }

  /** An arm along one axis: a shaft the whole length, and a tip to grab. */
  private arm(group: Group, axis: 0 | 1 | 2, tip: BufferGeometry, handle: GizmoHandle): void {
    const shaft = this.add(group, this.track(new CylinderGeometry(ARM_THICKNESS, ARM_THICKNESS, ARM_LENGTH, 8)), handle, axis);
    shaft.position.set(...(GIZMO_AXES[axis].map((value) => value * ARM_LENGTH / 2) as [number, number, number]));
    shaft.rotation.set(...AXIS_EULER[axis]);
    const head = this.add(group, tip, handle, axis);
    head.position.set(...(GIZMO_AXES[axis].map((value) => value * ARM_LENGTH) as [number, number, number]));
    head.rotation.set(...AXIS_EULER[axis]);
  }

  private buildTranslate(): void {
    const group = this.groups.translate;
    for (const axis of [0, 1, 2] as const) {
      this.arm(group, axis, this.track(new ConeGeometry(TIP_RADIUS, TIP_LENGTH, 12)), { kind: "axis", axis });
    }
    // A quad in each of the three planes, set out from the centre so it is not
    // sitting on top of the two arms that bound it.
    for (const axis of [0, 1, 2] as const) {
      const quad = this.add(group, this.track(new PlaneGeometry(PLANE_SIZE, PLANE_SIZE)), { kind: "plane", axis }, axis, 0.42);
      const offset = [0, 1, 2].map((other) => other === axis ? 0 : PLANE_OFFSET) as [number, number, number];
      quad.position.set(...offset);
      quad.rotation.set(...AXIS_EULER[axis]);
    }
  }

  private buildRotate(): void {
    const group = this.groups.rotate;
    for (const axis of [0, 1, 2] as const) {
      const ring = this.add(
        group,
        this.track(new TorusGeometry(RING_RADIUS, RING_THICKNESS, 8, 64)),
        { kind: "ring", axis },
        axis,
      );
      // A torus is built in the XY plane, so it already turns about Z; the other
      // two are that one stood on end.
      if (axis === 0) ring.rotation.set(0, Math.PI / 2, 0);
      else if (axis === 1) ring.rotation.set(Math.PI / 2, 0, 0);
    }
  }

  private buildScale(): void {
    const group = this.groups.scale;
    for (const axis of [0, 1, 2] as const) {
      this.arm(group, axis, this.track(new BoxGeometry(BOX_SIZE, BOX_SIZE, BOX_SIZE)), { kind: "axis", axis });
    }
    this.add(group, this.track(new BoxGeometry(BOX_SIZE * 1.3, BOX_SIZE * 1.3, BOX_SIZE * 1.3)), { kind: "uniform" }, -1);
  }

  /* ---- state ------------------------------------------------------------- */

  /**
   * Stand the gizmo at a point, or take it away.
   *
   * The point is in scene metres -- the selection's own centre, which the app
   * works out from the file's centimetres.
   */
  // 中文：摆放到指定中心点（场景米），或传 null 隐藏。
  set(origin: readonly [number, number, number] | null, mode: TransformMode, capabilities?: TransformCapabilities): void {
    this.placed = origin !== null;
    this.root.visible = this.placed;
    if (!origin) return;
    if (capabilities) this.capabilities = capabilities;
    this.root.position.set(origin[0], origin[1], origin[2]);
    if (mode !== this.mode) {
      this.mode = mode;
      this.applyMode();
    }
    this.paint();
  }

  /** Which handle the pointer is over, and which one it is holding. */
  setHighlight(hovered: GizmoHandle | null, held: GizmoHandle | null): void {
    if (handlesEqual(hovered, this.hovered) && handlesEqual(held, this.held)) return;
    this.hovered = hovered;
    this.held = held;
    this.paint();
  }

  setVisible(value: boolean): void {
    this.root.visible = value && this.placed;
  }

  private applyMode(): void {
    for (const [name, group] of Object.entries(this.groups)) group.visible = name === this.mode;
  }

  private paint(): void {
    for (const part of this.parts) {
      part.mesh.visible = this.allowed(part.handle);
      const material = part.mesh.material as MeshBasicMaterial;
      const base = part.axis < 0 ? HANDLE_HOVER : AXIS_COLORS[part.axis];
      const active = part.axis < 0 ? HANDLE_HOVER : AXIS_ACTIVE[part.axis];
      const held = handlesEqual(part.handle, this.held);
      const hovered = handlesEqual(part.handle, this.hovered);
      material.color.setHex(held ? HANDLE_HOVER : hovered ? active : base);
      // Everything else fades while one handle is held, so the axis being
      // dragged is the only thing on screen making a claim.
      const dimmed = this.held !== null && !held;
      const opacity = part.handle.kind === "plane" ? 0.42 : 1;
      material.opacity = dimmed ? opacity * 0.25 : opacity;
      material.transparent = material.opacity < 1;
    }
  }

  /* ---- picking and the frame --------------------------------------------- */

  /**
   * The handles, for a press to pick against.
   *
   * Only the ones the current mode draws, and only while the gizmo is up:
   * `Raycaster` does not consult `visible`, so a hidden ring left in this list
   * would still be grabbable from under the arrows standing in its place.
   */
  get handleTargets(): Object3D[] {
    if (!this.placed || !this.root.visible) return [];
    return this.parts.filter((part) => this.groups[this.mode].children.includes(part.mesh) && this.allowed(part.handle)).map((part) => part.mesh);
  }

  private allowed(handle: GizmoHandle): boolean {
    if (this.mode === "translate") return true;
    if (this.mode === "scale") return this.capabilities.scale;
    return handle.kind === "ring" && this.capabilities.rotateAxes[handle.axis];
  }

  handleOf(object: Object3D | null | undefined): GizmoHandle | null {
    return (object?.userData?.gizmoHandle as GizmoHandle | undefined) ?? null;
  }

  /** The gizmo's own centre, which a drag measures against. */
  get origin(): Vector3 { return this.root.position.clone(); }

  /**
   * Keep the gizmo the same size on screen, and settle its matrices.
   *
   * The same arithmetic `RegionGizmo` uses: a metre at distance `d` covers
   * `viewportHeight / (2 d tan(fov/2))` pixels, so a gizmo wanting
   * `GIZMO_PIXELS` of them is that many metres across.
   */
  // 中文：按相机距离缩放整体，使其屏幕尺寸恒定。
  faceCamera(camera: PerspectiveCamera, viewportHeight: number): void {
    if (!this.placed || !this.root.visible) return;
    const perPixel = 2 * Math.tan(camera.fov * Math.PI / 360) / Math.max(viewportHeight, 1);
    const scale = camera.position.distanceTo(this.root.position) * perPixel * GIZMO_PIXELS;
    this.root.scale.setScalar(Math.min(MAX_SCREEN_SCALE, Math.max(MIN_SCREEN_SCALE, scale)));
    this.root.updateMatrixWorld(true);
  }

  dispose(): void {
    for (const part of this.parts) (part.mesh.material as MeshBasicMaterial).dispose();
    for (const geometry of this.geometries) geometry.dispose();
    this.root.parent?.remove(this.root);
  }
}
