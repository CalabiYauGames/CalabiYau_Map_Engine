import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Matrix4, PerspectiveCamera } from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FreeCameraController } from "../scene/camera/FreeCameraController";
import { SceneController } from "../scene/SceneController";

type SceneControllerInternals = {
  gesture: { kind: string } | null;
  pointRegion: object | null;
  cameraMovementEnabled(): boolean;
};

type HoverRefreshInternals = {
  editing: boolean;
  controls: { isDragging: boolean };
  pendingPointer: { x: number; y: number };
  hoverPointerX: number;
  hoverPointerY: number;
  hoverView: Matrix4;
  hoverProjection: Matrix4;
  camera: PerspectiveCamera;
  resolveHover: ReturnType<typeof vi.fn>;
  lastHover: object;
  showHover: ReturnType<typeof vi.fn>;
  callbacks: { onEditHover: ReturnType<typeof vi.fn>; onEditCommit: ReturnType<typeof vi.fn> };
  pointRegion: null;
  gesture: { kind: string };
  advanceGesture: ReturnType<typeof vi.fn>;
  updateHover(): void;
};

const GESTURE_KINDS = ["region", "move", "face", "stroke", "transform"] as const;

const cleanups: (() => void)[] = [];

function sceneInteraction(kind: string | null, waitingSecondPoint = false): SceneControllerInternals {
  const controller = Object.create(SceneController.prototype) as SceneControllerInternals;
  controller.gesture = kind === null ? null : { kind };
  controller.pointRegion = waitingSecondPoint ? {} : null;
  return controller;
}

function cameraHarness() {
  const camera = new PerspectiveCamera();
  camera.lookAt(0, 0, -1);
  const element = document.createElement("div");
  document.body.append(element);
  element.setPointerCapture = vi.fn();
  element.hasPointerCapture = vi.fn(() => false);
  element.releasePointerCapture = vi.fn();
  const controls = new FreeCameraController(camera, element);
  controls.setSpeed(10);
  cleanups.push(() => controls.dispose());
  return { camera, controls, element };
}

function keyDown(element: HTMLElement, code: string, options: KeyboardEventInit = {}): void {
  element.dispatchEvent(new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    code,
    ...options,
  }));
}

function hoverRefreshHarness(kind: string): HoverRefreshInternals {
  const camera = new PerspectiveCamera();
  camera.updateMatrixWorld();
  const oldView = camera.matrixWorld.clone();
  camera.position.x = 1;
  camera.updateMatrixWorld();
  const hit = {
    id: 1,
    cell: [1, 2, 3],
    hitCell: [1, 2, 3],
    onSurface: true,
    planeAxis: 2,
  };
  const controller = Object.create(SceneController.prototype) as HoverRefreshInternals;
  Object.assign(controller, {
    editing: true,
    controls: { isDragging: false },
    pendingPointer: { x: 120, y: 80 },
    hoverPointerX: 120,
    hoverPointerY: 80,
    hoverView: oldView,
    hoverProjection: camera.projectionMatrix.clone(),
    camera,
    resolveHover: vi.fn(() => hit),
    lastHover: hit,
    showHover: vi.fn(),
    callbacks: { onEditHover: vi.fn(), onEditCommit: vi.fn() },
    pointRegion: null,
    gesture: { kind },
    advanceGesture: vi.fn(),
  });
  return controller;
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
});

describe("camera movement during edit gestures", () => {
  it.each(GESTURE_KINDS)("keeps held directional movement active during a %s gesture", (kind) => {
    const interaction = sceneInteraction(kind);
    const { camera, controls, element } = cameraHarness();

    keyDown(element, "KeyW");
    controls.update(1, interaction.cameraMovementEnabled());

    expect(camera.position.z).toBeCloseTo(-10);
  });

  it.each([
    ["KeyW", {}, [0, 0, -10]],
    ["KeyA", {}, [-10, 0, 0]],
    ["KeyS", {}, [0, 0, 10]],
    ["KeyD", {}, [10, 0, 0]],
    ["Space", {}, [0, 10, 0]],
    ["AltLeft", { altKey: true }, [0, -10, 0]],
  ] as const)("supports %s movement during an active edit", (code, options, expected) => {
    const interaction = sceneInteraction("stroke");
    const { camera, controls, element } = cameraHarness();

    keyDown(element, code, options);
    controls.update(1, interaction.cameraMovementEnabled());

    expected.forEach((value, axis) => expect(camera.position.getComponent(axis)).toBeCloseTo(value));
  });

  it("keeps movement available while a two-point region waits for its second point", () => {
    const interaction = sceneInteraction(null, true);
    const { camera, controls, element } = cameraHarness();

    keyDown(element, "KeyW");
    controls.update(1, interaction.cameraMovementEnabled());

    expect(camera.position.z).toBeCloseTo(-10);
  });

  it("keeps Shift acceleration available during a transform", () => {
    const interaction = sceneInteraction("transform");
    const { camera, controls, element } = cameraHarness();

    keyDown(element, "ShiftLeft", { shiftKey: true });
    keyDown(element, "KeyW", { shiftKey: true });
    controls.update(1, interaction.cameraMovementEnabled());

    expect(camera.position.z).toBeCloseTo(-40);
  });

  it("still blocks movement when an input owns the keyboard", () => {
    const interaction = sceneInteraction("stroke");
    const { camera, controls } = cameraHarness();
    const input = document.createElement("input");
    document.body.append(input);
    input.focus();

    keyDown(input, "KeyW");
    controls.update(1, interaction.cameraMovementEnabled());

    expect(camera.position.toArray()).toEqual([0, 0, 0]);
  });

  it.each(GESTURE_KINDS)("refreshes a %s gesture from the new camera ray without committing", (kind) => {
    const controller = hoverRefreshHarness(kind);

    controller.updateHover();

    expect(controller.resolveHover).toHaveBeenCalledTimes(1);
    expect(controller.advanceGesture).toHaveBeenCalledWith(controller.lastHover, 120, 80, true);
    expect(controller.callbacks.onEditCommit).not.toHaveBeenCalled();
  });

  it("uses the interaction policy in the rendered frame update", () => {
    const source = readFileSync(join(process.cwd(), "src/scene/SceneController.ts"), "utf8");
    expect(source).toMatch(
      /this\.controls\.update\(\s*delta,\s*this\.cameraMovementEnabled\(\)\s*\)/,
    );
  });
});
