import { afterEach, describe, expect, it, vi } from "vitest";
import { PerspectiveCamera } from "three";
import {
  FreeCameraController,
  type FreeCameraControllerCallbacks,
} from "../scene/camera/FreeCameraController";
import { PrimaryTouchArbiter } from "../scene/camera/touchPrimary";
import { useShortcutStore } from "../state/shortcutStore";

const cleanups: (() => void)[] = [];

function setup(callbacks: FreeCameraControllerCallbacks = {}) {
  const camera = new PerspectiveCamera();
  camera.lookAt(0, 0, -1);
  const element = document.createElement("div");
  document.body.append(element);
  const captured = new Set<number>();
  element.setPointerCapture = vi.fn((pointerId) => captured.add(pointerId));
  element.hasPointerCapture = vi.fn((pointerId) => captured.has(pointerId));
  element.releasePointerCapture = vi.fn((pointerId) => { captured.delete(pointerId); });
  const controls = new FreeCameraController(camera, element, callbacks);
  controls.setSpeed(10);
  cleanups.push(() => controls.dispose());
  return { camera, controls, element, captured };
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

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
  useShortcutStore.getState().resetAll();
  localStorage.clear();
});

describe("free camera keyboard movement", () => {
  it("moves with WASD, Space and left Alt", () => {
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyW");
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-10);
    key(element, "keyup", "KeyW");

    key(element, "keydown", "Space");
    controls.update(1);
    expect(camera.position.y).toBeCloseTo(10);
    key(element, "keyup", "Space");

    key(element, "keydown", "AltLeft", { altKey: true });
    controls.update(1);
    expect(camera.position.y).toBeCloseTo(0);
  });

  it("leaves E, Q and right Alt to commands and keyboard layouts", () => {
    const { camera, controls, element } = setup();
    for (const code of ["KeyE", "KeyQ", "AltRight"]) key(element, "keydown", code, { altKey: code === "AltRight" });
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);
  });

  it("does not move for Ctrl or Meta shortcuts", () => {
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyS", { ctrlKey: true });
    controls.update(1);
    key(element, "keyup", "ControlLeft");
    controls.update(1);

    key(element, "keydown", "KeyD", { metaKey: true });
    controls.update(1);
    key(element, "keyup", "MetaLeft");
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);
  });

  it.each([
    ["Ctrl", "ControlLeft", { ctrlKey: true }],
    ["Meta", "MetaLeft", { metaKey: true }],
  ] as const)("resumes a physically held movement key after %s is released", (_label, modifierCode, modifier) => {
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyW");
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-10);

    key(element, "keydown", modifierCode, modifier);
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-10);

    key(element, "keyup", modifierCode);
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-20);
  });

  it("does not take Space from an interactive control", () => {
    const { camera, controls } = setup();
    const button = document.createElement("button");
    document.body.append(button);
    key(button, "keydown", "Space");
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);
  });

  it("stays still while an interactive control is focused or a modal is open", () => {
    const { camera, controls, element } = setup();
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    key(element, "keydown", "KeyW");
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);

    input.blur();
    const modal = document.createElement("section");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    key(element, "keydown", "KeyW");
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);
  });

  it("pauses and clears held movement while an edit gesture is active", () => {
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyW");
    controls.update(1, false);
    controls.update(1, true);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);
  });

  it("clears held movement when the window loses focus", () => {
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyW");
    window.dispatchEvent(new Event("blur"));
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);
  });

  it("honors a customized movement key", () => {
    useShortcutStore.getState().setBinding("camera-forward", { code: "KeyI", primary: false, alt: false, shift: false });
    const { camera, controls, element } = setup();
    key(element, "keydown", "KeyW");
    controls.update(1);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);

    key(element, "keydown", "KeyI");
    controls.update(1);
    expect(camera.position.z).toBeCloseTo(-10);
  });
});

describe("free camera pointer gestures", () => {
  it("keeps a single touch for the scene and never treats it as a right drag", () => {
    const onTouchGestureStart = vi.fn();
    const { camera, controls, element } = setup({ onTouchGestureStart });
    const sceneEvents: string[] = [];
    for (const type of ["pointerdown", "pointermove", "pointerup"] as const) {
      element.addEventListener(type, () => sceneEvents.push(type));
    }
    const beforePosition = camera.position.clone();
    const beforeRotation = camera.quaternion.clone();

    pointer(element, "pointerdown", 1, 80, 90);
    pointer(element, "pointermove", 1, 84, 94);
    pointer(element, "pointerup", 1, 84, 94);

    expect(sceneEvents).toEqual(["pointerdown", "pointermove", "pointerup"]);
    expect(onTouchGestureStart).not.toHaveBeenCalled();
    expect(controls.isDragging).toBe(false);
    expect(camera.position.equals(beforePosition)).toBe(true);
    expect(camera.quaternion.equals(beforeRotation)).toBe(true);
  });

  it("claims two touches before scene listeners and pans with their centroid", () => {
    const onTouchGestureStart = vi.fn(() => true);
    const { camera, controls, element, captured } = setup({ onTouchGestureStart });
    const sceneDown = vi.fn();
    element.addEventListener("pointerdown", sceneDown);

    pointer(element, "pointerdown", 1, 100, 100);
    const second = pointer(element, "pointerdown", 2, 200, 100);
    pointer(element, "pointermove", 1, 120, 110);
    pointer(element, "pointermove", 2, 220, 110);

    expect(sceneDown).toHaveBeenCalledTimes(1);
    expect(second.defaultPrevented).toBe(true);
    expect(onTouchGestureStart).toHaveBeenCalledTimes(1);
    expect(controls.isDragging).toBe(true);
    expect(captured).toEqual(new Set([1, 2]));
    expect(camera.position.x).toBeLessThan(-0.3);
    expect(camera.position.y).toBeGreaterThan(0.15);

    pointer(element, "pointerup", 1, 120, 110);
    expect(controls.isDragging).toBe(true);
    pointer(element, "pointerup", 2, 220, 110);
    expect(controls.isDragging).toBe(false);
    expect(captured.size).toBe(0);
  });

  it("cancels the reversible first touch before a two-finger sequence can edit", () => {
    const primary = new PrimaryTouchArbiter(6);
    const editActions: string[] = [];
    const { element } = setup({ onTouchGestureStart: () => primary.claimCamera() });
    element.addEventListener("pointerdown", (event) => {
      const touch = event as PointerEvent;
      primary.begin({
        pointerId: touch.pointerId,
        clientX: touch.clientX,
        clientY: touch.clientY,
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
      });
    });
    element.addEventListener("pointermove", (event) => {
      const touch = event as PointerEvent;
      const move = primary.move(touch.pointerId, touch.clientX, touch.clientY);
      if (typeof move !== "string") editActions.push("drag");
    });
    element.addEventListener("pointerup", (event) => {
      const end = primary.end((event as PointerEvent).pointerId);
      if (end !== "ignored") editActions.push(end.kind);
    });

    pointer(element, "pointerdown", 1, 100, 100);
    pointer(element, "pointerdown", 2, 200, 100);
    pointer(element, "pointermove", 1, 130, 120);
    pointer(element, "pointermove", 2, 230, 120);
    pointer(element, "pointerup", 1, 130, 120);
    pointer(element, "pointerup", 2, 230, 120);

    expect(editActions).toEqual([]);
  });

  it("dollies on pinch and yaws on a two-finger twist", () => {
    const pinch = setup({ onTouchGestureStart: () => true });
    pointer(pinch.element, "pointerdown", 1, 100, 100);
    pointer(pinch.element, "pointerdown", 2, 200, 100);
    pointer(pinch.element, "pointermove", 2, 240, 100);
    expect(pinch.camera.position.z).toBeLessThan(-1);

    const twist = setup({ onTouchGestureStart: () => true });
    const before = twist.camera.quaternion.clone();
    pointer(twist.element, "pointerdown", 1, 100, 100);
    pointer(twist.element, "pointerdown", 2, 200, 100);
    pointer(twist.element, "pointermove", 2, 100, 200);
    expect(twist.camera.quaternion.angleTo(before)).toBeGreaterThan(1);
  });

  it("keeps a recognized first-finger drag and swallows only extra contacts", () => {
    const onTouchGestureStart = vi.fn(() => false);
    const { camera, controls, element } = setup({ onTouchGestureStart });
    const sceneMoves: number[] = [];
    const sceneUps: number[] = [];
    element.addEventListener("pointermove", (event) => sceneMoves.push((event as PointerEvent).pointerId));
    element.addEventListener("pointerup", (event) => sceneUps.push((event as PointerEvent).pointerId));

    pointer(element, "pointerdown", 1, 100, 100);
    pointer(element, "pointerdown", 2, 200, 100);
    pointer(element, "pointermove", 1, 130, 100);
    pointer(element, "pointermove", 2, 230, 100);
    pointer(element, "pointerup", 2, 230, 100);
    pointer(element, "pointerup", 1, 130, 100);

    expect(onTouchGestureStart).toHaveBeenCalledTimes(1);
    expect(sceneMoves).toEqual([1]);
    expect(sceneUps).toEqual([1]);
    expect(controls.isDragging).toBe(false);
    expect(camera.position.toArray()).toEqual([0, 0, 0]);
  });

  it("clears a captured camera sequence on pointercancel", () => {
    const onTouchGestureEnd = vi.fn();
    const { controls, element, captured } = setup({
      onTouchGestureStart: () => true,
      onTouchGestureEnd,
    });
    pointer(element, "pointerdown", 1, 100, 100);
    pointer(element, "pointerdown", 2, 200, 100);
    pointer(element, "pointercancel", 1, 100, 100);
    pointer(element, "pointercancel", 2, 200, 100);
    expect(controls.isDragging).toBe(false);
    expect(captured.size).toBe(0);
    expect(onTouchGestureEnd).toHaveBeenCalledTimes(1);
  });

  it("preserves the desktop right-drag rotation path", () => {
    const { camera, controls, element } = setup();
    const before = camera.quaternion.clone();
    pointer(element, "pointerdown", 9, 100, 100, "mouse", 2);
    pointer(element, "pointermove", 9, 140, 120, "mouse", 2);
    expect(controls.isDragging).toBe(true);
    expect(camera.quaternion.angleTo(before)).toBeGreaterThan(0.1);
    pointer(element, "pointerup", 9, 140, 120, "mouse", 2);
    expect(controls.isDragging).toBe(false);
  });
});
