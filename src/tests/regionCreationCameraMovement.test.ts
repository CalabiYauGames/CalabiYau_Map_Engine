import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PerspectiveCamera } from "three";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FreeCameraController } from "../scene/camera/FreeCameraController";
import { SceneController } from "../scene/SceneController";

type SceneControllerInternals = {
  gesture: { kind: string } | null;
  pointRegion: object | null;
  cameraMovementEnabled(): boolean;
};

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

function holdForward(element: HTMLElement): void {
  element.dispatchEvent(new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    code: "KeyW",
  }));
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  document.body.replaceChildren();
});

describe("camera movement while creating a region", () => {
  it("keeps held directional movement active during a dragged region preview", () => {
    const interaction = sceneInteraction("region");
    const { camera, controls, element } = cameraHarness();

    holdForward(element);
    controls.update(1, interaction.cameraMovementEnabled());

    expect(camera.position.z).toBeCloseTo(-10);
  });

  it("keeps movement available while a two-point region waits for its second point", () => {
    const interaction = sceneInteraction(null, true);
    const { camera, controls, element } = cameraHarness();

    holdForward(element);
    controls.update(1, interaction.cameraMovementEnabled());

    expect(camera.position.z).toBeCloseTo(-10);
  });

  it.each(["move", "face", "stroke", "transform"])(
    "continues to block camera movement during a %s gesture",
    (kind) => {
      const interaction = sceneInteraction(kind);
      const { camera, controls, element } = cameraHarness();

      holdForward(element);
      controls.update(1, interaction.cameraMovementEnabled());

      expect(camera.position.toArray()).toEqual([0, 0, 0]);
    },
  );

  it("uses the interaction policy in the rendered frame update", () => {
    const source = readFileSync(join(process.cwd(), "src/scene/SceneController.ts"), "utf8");
    expect(source).toMatch(
      /this\.controls\.update\(\s*delta,\s*this\.cameraMovementEnabled\(\)\s*\)/,
    );
  });
});
