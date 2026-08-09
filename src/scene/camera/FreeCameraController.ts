import { Euler, MathUtils, PerspectiveCamera, Vector3 } from "three";

const UP = new Vector3(0, 1, 0);
const POINTER_SPEED = 0.002 * 2.25;
const MIN_POLAR_ANGLE = 0.09;
const MAX_POLAR_ANGLE = Math.PI - 0.09;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName);
}

export class FreeCameraController {
  private readonly keys = new Set<string>();
  private readonly euler = new Euler(0, 0, 0, "YXZ");
  private pointerId: number | null = null;
  private lastX = 0;
  private lastY = 0;
  private speed = 28;
  private readonly onKeyDown = (event: KeyboardEvent) => {
    if (!isEditableTarget(event.target)) this.keys.add(event.code);
  };
  private readonly onKeyUp = (event: KeyboardEvent) => this.keys.delete(event.code);
  private readonly onContextMenu = (event: MouseEvent) => event.preventDefault();
  private readonly onPointerDown = (event: PointerEvent) => {
    if (event.button !== 2 || this.pointerId !== null) return;
    event.preventDefault();
    this.pointerId = event.pointerId;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.euler.setFromQuaternion(this.camera.quaternion);
    this.element.setPointerCapture?.(event.pointerId);
  };
  private readonly onPointerMove = (event: PointerEvent) => {
    if (event.pointerId !== this.pointerId) return;
    const deltaX = event.clientX - this.lastX;
    const deltaY = event.clientY - this.lastY;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.euler.y -= deltaX * POINTER_SPEED;
    this.euler.x -= deltaY * POINTER_SPEED;
    this.euler.x = MathUtils.clamp(this.euler.x, Math.PI / 2 - MAX_POLAR_ANGLE, Math.PI / 2 - MIN_POLAR_ANGLE);
    this.camera.quaternion.setFromEuler(this.euler);
  };
  private readonly onPointerUp = (event: PointerEvent) => {
    if (event.pointerId !== this.pointerId) return;
    this.releasePointer(event.pointerId);
  };
  private readonly onWheel = (event: WheelEvent) => {
    event.preventDefault();
    this.speed = Math.max(0.05, Math.min(500, this.speed * Math.exp(-event.deltaY * 0.0015)));
  };

  constructor(private readonly camera: PerspectiveCamera, private readonly element: HTMLElement) {
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    element.addEventListener("contextmenu", this.onContextMenu);
    element.addEventListener("pointerdown", this.onPointerDown);
    element.addEventListener("pointermove", this.onPointerMove);
    element.addEventListener("pointerup", this.onPointerUp);
    element.addEventListener("pointercancel", this.onPointerUp);
    element.addEventListener("wheel", this.onWheel, { passive: false });
  }

  get currentSpeed(): number { return this.speed; }
  get isDragging(): boolean { return this.pointerId !== null; }

  focus(point: Vector3, radius: number): void {
    const direction = this.camera.getWorldDirection(new Vector3());
    if (!Number.isFinite(direction.lengthSq()) || direction.lengthSq() < Number.EPSILON) direction.set(0, 0, -1);
    const safeRadius = Number.isFinite(radius) ? Math.max(radius, 0.5) : 0.5;
    const halfFov = this.camera.fov * Math.PI / 360;
    const distance = Math.max(safeRadius / Math.sin(halfFov) * 1.15, safeRadius * 2);
    this.camera.position.copy(point).addScaledVector(direction, -distance);
    this.camera.near = Math.max(safeRadius * 0.001, 0.01);
    this.camera.far = Math.max(distance + safeRadius * 4, 1000);
    this.camera.lookAt(point);
    this.camera.updateProjectionMatrix();
  }

  update(deltaSeconds: number): void {
    const forward = this.camera.getWorldDirection(new Vector3()).setY(0);
    if (forward.lengthSq() < Number.EPSILON) forward.set(0, 0, -1);
    else forward.normalize();
    const right = new Vector3().crossVectors(forward, UP).normalize();
    const motion = new Vector3();
    if (this.keys.has("KeyW")) motion.add(forward);
    if (this.keys.has("KeyS")) motion.sub(forward);
    if (this.keys.has("KeyD")) motion.add(right);
    if (this.keys.has("KeyA")) motion.sub(right);
    if (this.keys.has("KeyE")) motion.y += 1;
    if (this.keys.has("KeyQ")) motion.y -= 1;
    if (motion.lengthSq() === 0) return;
    const fast = this.keys.has("ShiftLeft") || this.keys.has("ShiftRight");
    const precise = this.keys.has("AltLeft") || this.keys.has("AltRight");
    const multiplier = fast && precise ? 1 : fast ? 4 : precise ? 0.2 : 1;
    this.camera.position.addScaledVector(motion.normalize(), this.speed * multiplier * deltaSeconds);
  }

  dispose(): void {
    if (this.pointerId !== null) this.releasePointer(this.pointerId);
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    this.element.removeEventListener("contextmenu", this.onContextMenu);
    this.element.removeEventListener("pointerdown", this.onPointerDown);
    this.element.removeEventListener("pointermove", this.onPointerMove);
    this.element.removeEventListener("pointerup", this.onPointerUp);
    this.element.removeEventListener("pointercancel", this.onPointerUp);
    this.element.removeEventListener("wheel", this.onWheel);
  }

  private releasePointer(pointerId: number): void {
    this.pointerId = null;
    if (this.element.hasPointerCapture?.(pointerId)) this.element.releasePointerCapture(pointerId);
  }
}
