import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SceneController, SceneControllerCallbacks } from "../scene/SceneController";
import { SceneViewport } from "../ui/SceneViewport";

const controller = vi.hoisted(() => ({
  dispose: vi.fn(),
  setGridVisible: vi.fn(),
}));

vi.mock("../scene/SceneController", () => ({
  SceneController: class {
    dispose = controller.dispose;
    setGridVisible = controller.setGridVisible;
  },
}));

vi.mock("../state/settingsStore", () => ({
  useSettingsStore: { getState: () => ({ settings: {} }) },
}));

vi.mock("../state/viewPreferencesStore", () => ({
  useViewPreferencesStore: { getState: () => ({ gridVisible: true }) },
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  vi.clearAllMocks();
});

describe("scene viewport preferences", () => {
  it("applies the saved grid choice as soon as the controller is created", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    const controllerRef = { current: null as SceneController | null };
    root = createRoot(holder);

    act(() => root?.render(createElement(SceneViewport, {
      controllerRef,
      callbacks: {} as SceneControllerCallbacks,
    })));

    expect(controller.setGridVisible).toHaveBeenCalledOnce();
    expect(controller.setGridVisible).toHaveBeenCalledWith(true);
    expect(controllerRef.current).not.toBeNull();

    act(() => root?.unmount());
    root = null;
    expect(controller.dispose).toHaveBeenCalledOnce();
    expect(controllerRef.current).toBeNull();
  });
});
