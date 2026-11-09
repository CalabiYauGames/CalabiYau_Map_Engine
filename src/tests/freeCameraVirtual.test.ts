// 中文：虚拟摇杆/视角盘/调速与单指视角拖拽的相机行为，以及键盘路径不变的回归。
import { afterEach, describe, expect, it, vi } from "vitest";
import { Euler, PerspectiveCamera } from "three";
import {
  FreeCameraController,
  type FreeCameraControllerCallbacks,
} from "../scene/camera/FreeCameraController";
import { useShortcutStore } from "../state/shortcutStore";

/** POINTER_SPEED * sensitivity 1, mirroring the module's own constant. */
const LOOK_STEP = 0.002 * 2.25;
const MIN_POLAR_ANGLE = 0.09;

const cleanups: (() => void)[] = [];

/**
 * A controller on an element inside a wrapper.
 *
 * The wrapper is what proves consumption: the controller listens on `element`
 * in the capture phase, so a bubbling listener on the parent only ever runs for
 * an event that was allowed to keep propagating.
 */
function setup(callbacks: FreeCameraControllerCallbacks = {}) {
  const camera = new PerspectiveCamera();
  camera.lookAt(0, 0, -1);
  const parent = document.createElement("div");
  const element = document.createElement("div");
  parent.append(element);
  document.body.append(parent);
  const captured = new Set<number>();
  element.setPointerCapture = vi.fn((pointerId) => captured.add(pointerId));
  element.hasPointerCapture = vi.fn((pointerId) => captured.has(pointerId));
  element.releasePointerCapture = vi.fn((pointerId) => { captured.delete(pointerId); });
  const controls = new FreeCameraController(camera, element, callbacks);
  controls.setSpeed(10);
  cleanups.push(() => controls.dispose());
  const parentEvents: string[] = [];
  for (const type of ["pointerdown", "pointermove", "pointerup"] as const) {
    parent.addEventListener(type, () => parentEvents.push(type));
  }
  return { camera, controls, element, parent, parentEvents, captured };
}

function key(target: EventTarget, type: "keydown" | "keyup", code: string, options: KeyboardEventInit = {}): void {
  target.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, code, ...options }));
}

function pointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  pointerId: number,
  clientX: number,
  clientY: number,
  pointerType: "touch" | "mouse" = "touch",
  button = pointerType === "mouse" ? 2 : 0,
): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX, clientY });
  Object.defineProperties(event, {
    pointerId: { value: pointerId },
    pointerType: { value: pointerType },
    isPrimary: { value: pointerId === 1 },
  });
  target.dispatchEvent(event);
  return event;
}

function orientation(camera: PerspectiveCamera): Euler {
  return new Euler(0, 0, 0, "YXZ").setFromQuaternion(camera.quaternion);
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  useShortcutStore.getState().resetAll();
  localStorage.clear();
});

describe("virtual analog travel", () => {
  it("moves a fraction of full speed for a partly pushed stick", () => {
    const { camera, controls } = setup();
    controls.setVirtualMove(0, 0.25);
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-2.5, 10);
    expect(camera.position.x).toBeCloseTo(0, 10);
  });

  it("strafes right for a positive x", () => {
    const { camera, controls } = setup();
    controls.setVirtualMove(1, 0);
    controls.update(1);
    expect(camera.position.x).toBeCloseTo(10, 10);
    expect(camera.position.z).toBeCloseTo(0, 10);
  });

  it("clamps a stick pushed past its circle", () => {
    const { camera, controls } = setup();
    controls.setVirtualMove(0, 5);
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-10, 10);
  });

  it("keeps the keyboard diagonal at exactly one unit of speed", () => {
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyW");
    key(element, "keydown", "KeyD");
    controls.update(1);
    // What the pre-virtual code produced: the summed basis, normalized.
    const expected = 10 / Math.SQRT2;
    expect(camera.position.x).toBeCloseTo(expected, 12);
    expect(camera.position.z).toBeCloseTo(-expected, 12);
    expect(camera.position.y).toBe(0);
  });

  it("caps a key and a stick pulling the same way at full speed", () => {
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyW");
    controls.setVirtualMove(0, 1);
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-10, 10);
  });

  it("still drives the stick while a stale Ctrl blocks the keys", () => {
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyW", { ctrlKey: true });
    key(element, "keydown", "ControlLeft", { ctrlKey: true });
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);

    controls.setVirtualMove(0, 1);
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-10, 10);
  });

  it("brakes while the frame is disabled or a modal is open", () => {
    const { camera, controls } = setup();
    controls.setVirtualMove(0, 1);
    controls.update(1, false);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);

    const modal = document.createElement("section");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);

    modal.remove();
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-10, 10);
  });

  it("flies along world Y even while pitched down", () => {
    const { camera, controls } = setup();
    camera.lookAt(0, -1, -1);
    controls.setVirtualVertical(1);
    controls.update(1);
    expect(camera.position.x).toBeCloseTo(0, 10);
    expect(camera.position.y).toBeCloseTo(10, 10);
    expect(camera.position.z).toBeCloseTo(0, 10);

    controls.setVirtualVertical(-1);
    controls.update(1);
    expect(camera.position.y).toBeCloseTo(0, 10);
  });

  it("multiplies analog travel by the boost latch", () => {
    const { camera, controls } = setup();
    controls.setBoostMultiplier(4);
    controls.setVirtualMove(0, 1);
    controls.setVirtualBoost(true);
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-40, 10);

    controls.setVirtualBoost(false);
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-50, 10);
  });
});

describe("virtual look", () => {
  it("yaws and pitches by a pixel delta", () => {
    const { camera, controls } = setup();
    controls.lookBy(40, 20);
    const euler = orientation(camera);
    expect(euler.y).toBeCloseTo(-40 * LOOK_STEP, 12);
    expect(euler.x).toBeCloseTo(-20 * LOOK_STEP, 12);
  });

  it("scales by the gain and accumulates across calls", () => {
    const { camera, controls } = setup();
    controls.lookBy(10, 0, 1.6);
    controls.lookBy(10, 0, 1.6);
    expect(orientation(camera).y).toBeCloseTo(-20 * LOOK_STEP * 1.6, 12);
  });

  it("honours invert Y", () => {
    const { camera, controls } = setup();
    controls.setInvertY(true);
    controls.lookBy(0, 20);
    expect(orientation(camera).x).toBeCloseTo(20 * LOOK_STEP, 12);
  });

  it("clamps pitch at the poles", () => {
    const up = setup();
    up.controls.lookBy(0, -100000);
    expect(orientation(up.camera).x).toBeCloseTo(Math.PI / 2 - MIN_POLAR_ANGLE, 10);

    const down = setup();
    down.controls.lookBy(0, 100000);
    expect(orientation(down.camera).x).toBeCloseTo(-(Math.PI / 2 - MIN_POLAR_ANGLE), 10);
  });

  it("reproduces the mouse right-drag exactly and leaves it alone", () => {
    const drag = setup();
    pointer(drag.element, "pointerdown", 9, 100, 100, "mouse", 2);
    pointer(drag.element, "pointermove", 9, 140, 120, "mouse", 2);
    pointer(drag.element, "pointerup", 9, 140, 120, "mouse", 2);
    const dragged = orientation(drag.camera);
    // The desktop numbers, written out rather than derived from the new path.
    expect(dragged.y).toBeCloseTo(-40 * LOOK_STEP, 12);
    expect(dragged.x).toBeCloseTo(-20 * LOOK_STEP, 12);

    const look = setup();
    look.controls.lookBy(40, 20, 1);
    expect(look.camera.quaternion.angleTo(drag.camera.quaternion)).toBeCloseTo(0, 12);
  });

  it("does not disturb a right-drag that follows a look pad", () => {
    const plain = setup();
    pointer(plain.element, "pointerdown", 9, 100, 100, "mouse", 2);
    pointer(plain.element, "pointermove", 9, 130, 90, "mouse", 2);

    const mixed = setup();
    mixed.controls.lookBy(0, 0, 1.6);
    pointer(mixed.element, "pointerdown", 9, 100, 100, "mouse", 2);
    mixed.controls.lookBy(0, 0, 1.6);
    pointer(mixed.element, "pointermove", 9, 130, 90, "mouse", 2);

    expect(mixed.camera.quaternion.angleTo(plain.camera.quaternion)).toBeCloseTo(0, 12);
  });
});

describe("virtual speed nudging", () => {
  it("steps by whole wheel notches", () => {
    const { controls } = setup();
    controls.nudgeSpeed(1);
    expect(controls.currentSpeed).toBeCloseTo(10 * Math.exp(0.15), 10);
    controls.nudgeSpeed(-1);
    expect(controls.currentSpeed).toBeCloseTo(10, 10);
    controls.nudgeSpeed(3);
    expect(controls.currentSpeed).toBeCloseTo(10 * Math.exp(0.45), 10);
  });

  it("matches one notch of the wheel", () => {
    const wheeled = setup();
    wheeled.element.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, cancelable: true }));
    const stepped = setup();
    stepped.controls.nudgeSpeed(1);
    expect(stepped.controls.currentSpeed).toBeCloseTo(wheeled.controls.currentSpeed, 12);
  });

  it("clamps at both ends of the range", () => {
    const { controls } = setup();
    controls.nudgeSpeed(1000);
    expect(controls.currentSpeed).toBe(500);
    controls.nudgeSpeed(-1000);
    expect(controls.currentSpeed).toBe(0.05);
  });
});

describe("single-finger stick look", () => {
  it("takes a lone contact away from the scene and turns the view", () => {
    const onTouchGestureStart = vi.fn(() => true);
    const { camera, controls, element, parentEvents } = setup({ onTouchGestureStart });
    controls.setStickLookActive(true);
    const before = camera.quaternion.clone();

    const down = pointer(element, "pointerdown", 1, 100, 100);
    expect(down.defaultPrevented).toBe(true);
    expect(parentEvents).toEqual([]);
    expect(controls.isDragging).toBe(true);
    expect(camera.quaternion.equals(before)).toBe(true);

    pointer(element, "pointermove", 1, 140, 120);
    expect(parentEvents).toEqual([]);
    const euler = orientation(camera);
    expect(euler.y).toBeCloseTo(-40 * LOOK_STEP, 12);
    expect(euler.x).toBeCloseTo(-20 * LOOK_STEP, 12);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);

    pointer(element, "pointerup", 1, 140, 120);
    expect(parentEvents).toEqual([]);
    expect(controls.isDragging).toBe(false);
    expect(onTouchGestureStart).not.toHaveBeenCalled();
  });

  it("leaves a lone contact to the scene while the stick is idle", () => {
    const { controls, element, parentEvents } = setup();
    pointer(element, "pointerdown", 1, 100, 100);
    pointer(element, "pointermove", 1, 140, 120);
    expect(parentEvents).toEqual(["pointerdown", "pointermove"]);
    expect(controls.isDragging).toBe(false);
  });

  it("hands a second finger to the ordinary two-finger gesture", () => {
    const onTouchGestureStart = vi.fn(() => true);
    const { camera, controls, element } = setup({ onTouchGestureStart });
    controls.setStickLookActive(true);

    pointer(element, "pointerdown", 1, 100, 100);
    pointer(element, "pointerdown", 2, 200, 100);
    expect(onTouchGestureStart).toHaveBeenCalledTimes(1);
    expect(controls.isDragging).toBe(true);

    const turned = camera.quaternion.clone();
    pointer(element, "pointermove", 1, 120, 110);
    pointer(element, "pointermove", 2, 220, 110);
    // The pan the two-finger path owns, not a look: position moved, and the
    // centroid pan leaves the heading alone.
    expect(camera.position.x).toBeLessThan(-0.3);
    expect(camera.quaternion.angleTo(turned)).toBeCloseTo(0, 10);

    pointer(element, "pointerup", 1, 120, 110);
    pointer(element, "pointerup", 2, 220, 110);
    expect(controls.isDragging).toBe(false);
  });

  it("clears the look on pointercancel", () => {
    const { controls, element, captured } = setup();
    controls.setStickLookActive(true);
    pointer(element, "pointerdown", 1, 100, 100);
    expect(controls.isDragging).toBe(true);
    pointer(element, "pointercancel", 1, 100, 100);
    expect(controls.isDragging).toBe(false);
    expect(captured.size).toBe(0);

    // A later contact is free to start a fresh look.
    pointer(element, "pointerdown", 2, 100, 100);
    expect(controls.isDragging).toBe(true);
  });

  it("drops the look on dispose", () => {
    const { controls, element, captured } = setup();
    controls.setStickLookActive(true);
    pointer(element, "pointerdown", 1, 100, 100);
    controls.dispose();
    expect(controls.isDragging).toBe(false);
    expect(captured.size).toBe(0);
  });
});

describe("touch look hand-off", () => {
  it("adopts a contact the scene has finished arbitrating", () => {
    const { camera, controls, element, parentEvents } = setup();
    pointer(element, "pointerdown", 1, 100, 100);
    pointer(element, "pointermove", 1, 112, 100);
    expect(controls.isDragging).toBe(false);

    // What the viewport does once its own arbiter has released the pointer.
    controls.beginTouchLook(1, 112, 100);
    expect(controls.isDragging).toBe(true);

    const seen = parentEvents.length;
    pointer(element, "pointermove", 1, 152, 100);
    expect(parentEvents.length).toBe(seen);
    expect(orientation(camera).y).toBeCloseTo(-40 * LOOK_STEP, 12);

    pointer(element, "pointerup", 1, 152, 100);
    expect(controls.isDragging).toBe(false);
  });

  it("keeps a live two-finger gesture rather than adopting a look", () => {
    const { camera, controls, element } = setup({ onTouchGestureStart: () => true });
    pointer(element, "pointerdown", 1, 100, 100);
    pointer(element, "pointerdown", 2, 200, 100);
    const before = camera.quaternion.clone();

    controls.beginTouchLook(1, 100, 100);
    pointer(element, "pointermove", 1, 140, 100);
    expect(camera.quaternion.angleTo(before)).toBeCloseTo(0, 10);
    expect(camera.position.x).toBeLessThan(0);
  });
});
