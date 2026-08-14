import { afterEach, describe, expect, it } from "vitest";
import { PerspectiveCamera } from "three";
import { FreeCameraController } from "../scene/camera/FreeCameraController";
import { useShortcutStore } from "../state/shortcutStore";

const cleanups: (() => void)[] = [];

function setup() {
  const camera = new PerspectiveCamera();
  camera.lookAt(0, 0, -1);
  const element = document.createElement("div");
  document.body.append(element);
  const controls = new FreeCameraController(camera, element);
  controls.setSpeed(10);
  cleanups.push(() => controls.dispose());
  return { camera, controls, element };
}

function key(target: EventTarget, type: "keydown" | "keyup", code: string, options: KeyboardEventInit = {}): void {
  target.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, code, ...options }));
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
