// 中文：自由飞行相机控制——键盘移动、右键环视、滚轮调速、双指手势与虚拟摇杆/视角。
import { Euler, MathUtils, PerspectiveCamera, Vector3 } from "three";
import { shortcutMatches, useShortcutStore, type ShortcutCommandId } from "../../state/shortcutStore";
import { viewportKeyboardBlocked } from "../../ui/keyboardGuards";

const UP = new Vector3(0, 1, 0);
const POINTER_SPEED = 0.002 * 2.25;
const MIN_POLAR_ANGLE = 0.09;
const MAX_POLAR_ANGLE = Math.PI - 0.09;
const MIN_SPEED = 0.05;
const MAX_SPEED = 500;
const TOUCH_PAN_SPEED = 0.0025;
const TOUCH_ZOOM_SPEED = 1.35;
type CameraMotion = "forward" | "left" | "backward" | "right" | "up" | "down" | "boost";
const MOTION_COMMANDS: readonly [ShortcutCommandId, CameraMotion][] = [
  ["camera-forward", "forward"], ["camera-left", "left"], ["camera-backward", "backward"],
  ["camera-right", "right"], ["camera-up", "up"], ["camera-down", "down"], ["camera-boost", "boost"],
];

interface TouchPoint {
  x: number;
  y: number;
}

/** The lone contact the virtual move stick turned into a look drag. */
interface TouchLook {
  pointerId: number;
  x: number;
  y: number;
}

interface TouchGestureFrame {
  centerX: number;
  centerY: number;
  distance: number;
  angle: number;
}

// 中文：触摸手势回调：返回 false 表示首次接触已锁定为场景拖拽。
export interface FreeCameraControllerCallbacks {
  /** Return false once the first contact has become a committed scene drag. */
  onTouchGestureStart?(): boolean | void;
  onTouchGestureEnd?(): void;
}

function touchFrame(points: ReadonlyMap<number, TouchPoint>): TouchGestureFrame | null {
  if (points.size !== 2) return null;
  const [first, second] = [...points.values()];
  const dx = second.x - first.x;
  const dy = second.y - first.y;
  return {
    centerX: (first.x + second.x) / 2,
    centerY: (first.y + second.y) / 2,
    distance: Math.hypot(dx, dy),
    angle: Math.atan2(dy, dx),
  };
}

function angleDelta(from: number, to: number): number {
  let delta = to - from;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
}

// 中文：Y 轴优先欧拉角相机控制，支持键盘/鼠标/触摸输入。
export class FreeCameraController {
  private readonly motions = new Set<CameraMotion>();
  private readonly motionByCode = new Map<string, CameraMotion>();
  private readonly euler = new Euler(0, 0, 0, "YXZ");
  // Scratch for `update`, which runs on every animation frame: three vectors per
  // frame is three vectors per frame the collector has to walk, for arithmetic
  // whose results never outlive the call.
  private readonly forward = new Vector3();
  private readonly right = new Vector3();
  private readonly motion = new Vector3();
  private readonly touchUp = new Vector3();
  private readonly touchPoints = new Map<number, TouchPoint>();
  private touchGesture: TouchGestureFrame | null = null;
  /** Remains true until every contact lifts, so one survivor never becomes a stray scene tap. */
  private touchSequenceActive = false;
  /** A recognized one-finger drag keeps its first pointer; every extra contact is swallowed. */
  private touchSequenceBlocked = false;
  private touchPrimaryId: number | null = null;
  private pointerId: number | null = null;
  private lastX = 0;
  private lastY = 0;
  private speed = 28;
  private boostMultiplier = 4;
  private sensitivity = 1;
  private invertY = false;
  private ctrlHeld = false;
  private metaHeld = false;
  /** Analog travel from the touch overlay's move stick; strafe right, forward. */
  private virtualMoveX = 0;
  private virtualMoveZ = 0;
  /** World-vertical travel while a 虚拟 fly button is held: -1, 0 or 1. */
  private virtualVertical = 0;
  private virtualBoost = false;
  /** While the move stick is held, a lone new contact turns the view. */
  private stickLookActive = false;
  private touchLook: TouchLook | null = null;
  private readonly onKeyDown = (event: KeyboardEvent) => {
    this.ctrlHeld = event.ctrlKey;
    this.metaHeld = event.metaKey;
    // Keep movement that was already held before the modifier, but never add
    // the letter from a shortcut such as Ctrl+S to the movement set.
    if (this.ctrlHeld || this.metaHeld) return;
    if (viewportKeyboardBlocked(event.target)) return;
    const bindings = useShortcutStore.getState().bindings;
    const motion = MOTION_COMMANDS.find(([command]) => shortcutMatches(event, command, bindings, { ignoreModifiers: true }))?.[1];
    if (!motion) return;
    this.motionByCode.set(event.code, motion);
    this.motions.add(motion);
  };
  private readonly onKeyUp = (event: KeyboardEvent) => {
    this.ctrlHeld = event.ctrlKey;
    this.metaHeld = event.metaKey;
    const motion = this.motionByCode.get(event.code);
    if (!motion) return;
    this.motionByCode.delete(event.code);
    if (![...this.motionByCode.values()].includes(motion)) this.motions.delete(motion);
  };
  private readonly clearKeys = () => {
    this.motions.clear();
    this.motionByCode.clear();
    this.ctrlHeld = false;
    this.metaHeld = false;
  };
  private readonly onVisibilityChange = () => {
    if (document.hidden) this.clearKeys();
  };
  private readonly onContextMenu = (event: MouseEvent) => event.preventDefault();
  private readonly onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      this.touchPoints.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.touchPoints.size === 1) this.touchPrimaryId = event.pointerId;
      this.capturePointer(event.pointerId);
      // A finger that lands while the move stick is held turns the view instead
      // of reaching the scene, so a resting thumb can never silently edit. A
      // second contact hands the sequence back to the two-finger gesture below,
      // exactly as if the first finger had never been looking.
      if (this.touchLook !== null && this.touchPoints.size >= 2) {
        this.touchLook = null;
      } else if (
        this.stickLookActive
        && this.touchPoints.size === 1
        && !this.touchSequenceActive
        && !this.touchSequenceBlocked
        && this.touchLook === null
      ) {
        this.touchLook = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (!this.touchSequenceActive && !this.touchSequenceBlocked && this.touchPoints.size >= 2) {
        if (this.callbacks.onTouchGestureStart?.() === false) {
          // Gesture recognition is locked to the first finger once it has
          // crossed scene slop. The new contact must still not become an edit.
          this.touchSequenceBlocked = true;
          this.touchGesture = null;
        } else {
          this.touchSequenceActive = true;
          this.touchGesture = touchFrame(this.touchPoints);
          // The scene may have released capture while cancelling its pending
          // tap. Reclaim every live contact for the camera before it moves.
          for (const pointerId of this.touchPoints.keys()) this.capturePointer(pointerId);
        }
      } else if (this.touchSequenceActive) {
        this.touchGesture = touchFrame(this.touchPoints);
      }
      event.preventDefault();
      if (this.touchSequenceActive || this.touchSequenceBlocked) event.stopImmediatePropagation();
      return;
    }
    // Right-drag turns the view; anything else belongs to the scene.
    if (event.button !== 2 || this.pointerId !== null) return;
    event.preventDefault();
    this.pointerId = event.pointerId;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    this.euler.setFromQuaternion(this.camera.quaternion);
    this.capturePointer(event.pointerId);
  };
  private readonly onPointerMove = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      if (!this.touchPoints.has(event.pointerId)) return;
      this.touchPoints.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const look = this.touchLook;
      if (look && look.pointerId === event.pointerId) {
        this.lookBy(event.clientX - look.x, event.clientY - look.y, 1);
        look.x = event.clientX;
        look.y = event.clientY;
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (this.touchSequenceBlocked) {
        if (event.pointerId !== this.touchPrimaryId) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        return;
      }
      if (!this.touchSequenceActive) return;
      const next = touchFrame(this.touchPoints);
      if (this.touchGesture && next) this.applyTouchGesture(this.touchGesture, next);
      this.touchGesture = next;
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (event.pointerId !== this.pointerId) return;
    const deltaX = event.clientX - this.lastX;
    const deltaY = event.clientY - this.lastY;
    this.lastX = event.clientX;
    this.lastY = event.clientY;
    // Accumulates on the euler seeded at pointerdown; the held button owns the
    // orientation for the whole drag.
    this.turnBy(deltaX, deltaY, 1);
  };
  private readonly onPointerUp = (event: PointerEvent) => {
    if (event.pointerType === "touch") {
      const looking = this.touchLook?.pointerId === event.pointerId;
      if (looking) this.touchLook = null;
      const sceneOwned = this.touchSequenceBlocked && event.pointerId === this.touchPrimaryId;
      const consumed = looking || this.touchSequenceActive || (this.touchSequenceBlocked && !sceneOwned);
      this.touchPoints.delete(event.pointerId);
      this.releaseCapturedPointer(event.pointerId);
      if (event.pointerId === this.touchPrimaryId) this.touchPrimaryId = null;
      this.touchGesture = touchFrame(this.touchPoints);
      if (consumed && this.touchPoints.size === 0) {
        if (this.touchSequenceActive) this.callbacks.onTouchGestureEnd?.();
      }
      if (this.touchPoints.size === 0) {
        this.touchSequenceActive = false;
        this.touchSequenceBlocked = false;
        this.touchPrimaryId = null;
      }
      if (consumed) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (event.pointerId !== this.pointerId) return;
    this.releasePointer(event.pointerId);
  };
  private readonly onWheel = (event: WheelEvent) => {
    event.preventDefault();
    this.speed = MathUtils.clamp(this.speed * Math.exp(-event.deltaY * 0.0015), MIN_SPEED, MAX_SPEED);
  };

  constructor(
    private readonly camera: PerspectiveCamera,
    private readonly element: HTMLElement,
    private readonly callbacks: FreeCameraControllerCallbacks = {},
  ) {
    window.addEventListener("keydown", this.onKeyDown);
    window.addEventListener("keyup", this.onKeyUp);
    window.addEventListener("blur", this.clearKeys);
    document.addEventListener("visibilitychange", this.onVisibilityChange);
    element.addEventListener("contextmenu", this.onContextMenu);
    // Capture phase lets the second finger stand down the scene's primary
    // action before that same pointerdown could start another edit gesture.
    element.addEventListener("pointerdown", this.onPointerDown, true);
    element.addEventListener("pointermove", this.onPointerMove, true);
    element.addEventListener("pointerup", this.onPointerUp, true);
    element.addEventListener("pointercancel", this.onPointerUp, true);
    element.addEventListener("wheel", this.onWheel, { passive: false });
  }

  get currentSpeed(): number { return this.speed; }
  get isDragging(): boolean {
    return this.pointerId !== null || this.touchSequenceActive || this.touchLook !== null;
  }

  /**
   * Analog travel from the touch overlay, in the camera's horizontal frame.
   *
   * Kept apart from the keyboard motion set rather than folded into it: the
   * keys are on/off and normalize to a unit vector, while a stick has to be
   * able to ask for a quarter of the speed. Both default to nothing, so a
   * desktop session never adds a term here.
   */
  // 中文：虚拟摇杆的模拟量移动（x 右平移、z 前进），各自限制在 [-1,1]。
  setVirtualMove(x: number, z: number): void {
    this.virtualMoveX = MathUtils.clamp(x, -1, 1);
    this.virtualMoveZ = MathUtils.clamp(z, -1, 1);
  }

  setVirtualVertical(y: number): void { this.virtualVertical = MathUtils.clamp(y, -1, 1); }
  setVirtualBoost(on: boolean): void { this.virtualBoost = on; }
  setStickLookActive(active: boolean): void { this.stickLookActive = active; }

  /**
   * Turn the view by a pixel delta, with the mouse right-drag's own maths.
   *
   * The euler is re-seeded from the camera on every call because these deltas
   * arrive one at a time from unrelated sources -- a look pad, a single-finger
   * drag -- with camera moves and resets in between, and nothing here owns the
   * orientation the way a held button does. The mouse path shares the maths
   * (`turnBy`) but keeps accumulating on the euler its press seeded.
   */
  // 中文：按像素增量转动视角（虚拟视角盘/单指拖拽），每次都从相机重新取欧拉角。
  lookBy(deltaX: number, deltaY: number, gain = 1): void {
    this.euler.setFromQuaternion(this.camera.quaternion);
    this.turnBy(deltaX, deltaY, gain);
  }

  /** Yaw and pitch the current euler by a pixel delta, clamp the pitch, and apply it. */
  // 中文：右键拖动与虚拟视角共用的转向数学（不重新取欧拉角）。
  private turnBy(deltaX: number, deltaY: number, gain: number): void {
    const step = POINTER_SPEED * this.sensitivity * gain;
    this.euler.y -= deltaX * step;
    this.euler.x -= (this.invertY ? -deltaY : deltaY) * step;
    this.euler.x = MathUtils.clamp(this.euler.x, Math.PI / 2 - MAX_POLAR_ANGLE, Math.PI / 2 - MIN_POLAR_ANGLE);
    this.camera.quaternion.setFromEuler(this.euler);
  }

  /** Step travel speed by whole wheel notches; positive is faster. */
  // 中文：以滚轮一格为单位调整飞行速度。
  nudgeSpeed(steps: number): void {
    this.speed = MathUtils.clamp(this.speed * Math.exp(steps * 0.15), MIN_SPEED, MAX_SPEED);
  }

  /**
   * Adopt a contact the scene has already finished arbitrating.
   *
   * Used when the viewport decides, part way through a one-finger drag, that
   * the drag means "turn the view": the pointer is still down and still
   * captured here, so tracking continues exactly as if this controller had
   * claimed it at pointerdown.
   */
  // 中文：接管场景已仲裁完毕的单指拖拽，转为视角拖拽。
  beginTouchLook(pointerId: number, clientX: number, clientY: number): void {
    if (this.touchSequenceActive || this.touchSequenceBlocked) return;
    this.touchPoints.set(pointerId, { x: clientX, y: clientY });
    if (this.touchPrimaryId === null) this.touchPrimaryId = pointerId;
    this.touchLook = { pointerId, x: clientX, y: clientY };
    this.capturePointer(pointerId);
  }

  /**
   * Reset the base travel speed.
   *
   * The wheel edits the same field, so a settings change deliberately discards
   * whatever the wheel had scrolled it to -- otherwise the number in the
   * settings page would not describe how the camera actually moves.
   */
  setSpeed(value: number): void { this.speed = MathUtils.clamp(value, MIN_SPEED, MAX_SPEED); }
  setBoostMultiplier(value: number): void { this.boostMultiplier = Math.max(1, value); }
  setSensitivity(value: number): void { this.sensitivity = Math.max(0.01, value); }
  setInvertY(value: boolean): void { this.invertY = value; }

  // 中文：保持当前朝向，后退到足以容纳指定半径的距离。
  focus(point: Vector3, radius: number): void {
    const direction = this.camera.getWorldDirection(this.forward);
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

  /**
   * Put the camera at a given point looking at another.
   *
   * `focus` keeps the current heading and only backs off far enough to frame a
   * radius; this one is the direct form, for reproducing a view whose position
   * is already known.
   */
  // 中文：将相机直接放到指定位置并看向目标点。
  placeAt(position: Vector3, target: Vector3): void {
    this.camera.position.copy(position);
    this.camera.lookAt(target);
    this.camera.updateProjectionMatrix();
  }

  // 中文：每帧根据按键与虚拟摇杆状态沿水平前方/右方/垂直方向平移。
  update(deltaSeconds: number, enabled = true): void {
    if (!enabled || viewportKeyboardBlocked(null)) {
      this.motions.clear();
      this.motionByCode.clear();
      return;
    }
    const forward = this.camera.getWorldDirection(this.forward).setY(0);
    if (forward.lengthSq() < Number.EPSILON) forward.set(0, 0, -1);
    else forward.normalize();
    const right = this.right.crossVectors(forward, UP).normalize();
    const motion = this.motion.set(0, 0, 0);
    // A held Ctrl or Meta means the keys belong to a shortcut chord, not to
    // travel. It says nothing about a thumb on the stick, which is why this is
    // a guard on the keyboard terms rather than on the whole frame.
    if (!this.ctrlHeld && !this.metaHeld) {
      if (this.motions.has("forward")) motion.add(forward);
      if (this.motions.has("backward")) motion.sub(forward);
      if (this.motions.has("right")) motion.add(right);
      if (this.motions.has("left")) motion.sub(right);
      if (this.motions.has("up")) motion.y += 1;
      if (this.motions.has("down")) motion.y -= 1;
      // Normalized here, before any analog term, so a keyboard-only frame is
      // the same arithmetic it always was: unit vector * speed * boost * dt.
      if (motion.lengthSq() !== 0) motion.normalize();
    }
    if (this.virtualMoveZ !== 0 || this.virtualMoveX !== 0 || this.virtualVertical !== 0) {
      motion.addScaledVector(forward, this.virtualMoveZ);
      motion.addScaledVector(right, this.virtualMoveX);
      motion.y += this.virtualVertical;
      // Keys plus a stick can ask for more than full speed; the direction is
      // kept and only the magnitude is capped.
      const length = motion.length();
      if (length > 1) motion.divideScalar(length);
    }
    if (motion.lengthSq() === 0) return;
    const fast = this.motions.has("boost") || this.virtualBoost;
    this.camera.position.addScaledVector(motion, this.speed * (fast ? this.boostMultiplier : 1) * deltaSeconds);
  }

  dispose(): void {
    if (this.pointerId !== null) this.releasePointer(this.pointerId);
    for (const pointerId of this.touchPoints.keys()) this.releaseCapturedPointer(pointerId);
    this.touchPoints.clear();
    this.touchGesture = null;
    this.touchSequenceActive = false;
    this.touchSequenceBlocked = false;
    this.touchPrimaryId = null;
    this.touchLook = null;
    this.stickLookActive = false;
    this.virtualMoveX = 0;
    this.virtualMoveZ = 0;
    this.virtualVertical = 0;
    this.virtualBoost = false;
    window.removeEventListener("keydown", this.onKeyDown);
    window.removeEventListener("keyup", this.onKeyUp);
    window.removeEventListener("blur", this.clearKeys);
    document.removeEventListener("visibilitychange", this.onVisibilityChange);
    this.element.removeEventListener("contextmenu", this.onContextMenu);
    this.element.removeEventListener("pointerdown", this.onPointerDown, true);
    this.element.removeEventListener("pointermove", this.onPointerMove, true);
    this.element.removeEventListener("pointerup", this.onPointerUp, true);
    this.element.removeEventListener("pointercancel", this.onPointerUp, true);
    this.element.removeEventListener("wheel", this.onWheel);
  }

  private releasePointer(pointerId: number): void {
    this.pointerId = null;
    this.releaseCapturedPointer(pointerId);
  }

  private capturePointer(pointerId: number): void {
    try {
      this.element.setPointerCapture?.(pointerId);
    } catch {
      // Older WebViews can reject capture while still delivering local moves.
    }
  }

  private releaseCapturedPointer(pointerId: number): void {
    try {
      if (this.element.hasPointerCapture?.(pointerId)) this.element.releasePointerCapture(pointerId);
    } catch {
      // Cancellation can implicitly release capture before its event arrives.
    }
  }

  /** Map the two-contact affine gesture onto this free camera's own semantics. */
  // 中文：双指手势映射为平移、推拉与扭转（围绕垂直轴旋转）。
  private applyTouchGesture(previous: TouchGestureFrame, next: TouchGestureFrame): void {
    const forward = this.camera.getWorldDirection(this.forward);
    if (!Number.isFinite(forward.lengthSq()) || forward.lengthSq() < Number.EPSILON) forward.set(0, 0, -1);
    else forward.normalize();
    const right = this.right.crossVectors(forward, UP);
    if (right.lengthSq() < Number.EPSILON) right.set(1, 0, 0);
    else right.normalize();
    const screenUp = this.touchUp.crossVectors(right, forward).normalize();
    const panScale = Math.max(this.speed, 1) * TOUCH_PAN_SPEED;
    this.camera.position.addScaledVector(right, -(next.centerX - previous.centerX) * panScale);
    this.camera.position.addScaledVector(screenUp, (next.centerY - previous.centerY) * panScale);

    if (previous.distance > 1 && next.distance > 1) {
      const dolly = Math.log(next.distance / previous.distance) * Math.max(this.speed, 1) * TOUCH_ZOOM_SPEED;
      this.camera.position.addScaledVector(forward, dolly);
    }

    const twist = angleDelta(previous.angle, next.angle);
    if (twist !== 0) {
      this.euler.setFromQuaternion(this.camera.quaternion);
      this.euler.y -= twist * this.sensitivity;
      this.euler.x = MathUtils.clamp(this.euler.x, Math.PI / 2 - MAX_POLAR_ANGLE, Math.PI / 2 - MIN_POLAR_ANGLE);
      this.camera.quaternion.setFromEuler(this.euler);
    }
  }
}
