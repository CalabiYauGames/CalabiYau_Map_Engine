import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { cellAt, gameAxesOf } from "../editor/cells";
import { StatusBar } from "../ui/StatusBar";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

describe("camera readout", () => {
  it("speaks the game's axes, so Z is the height and floor() is the cell", () => {
    const scene: [number, number, number] = [-3.4, 5.2, -12.9];
    expect(gameAxesOf(scene)).toEqual([3.4, 12.9, 5.2]);
    expect(gameAxesOf(scene).map(Math.floor)).toEqual(cellAt({ x: scene[0], y: scene[1], z: scene[2] }));
    expect(Object.is(gameAxesOf([0, 0, 0])[0], -0)).toBe(false);
  });

  it("labels each value with its axis", () => {
    const holder = document.createElement("div");
    document.body.append(holder);
    const root = createRoot(holder);
    roots.push(root);
    act(() => root.render(createElement(StatusBar, {
      phase: "ready",
      metrics: { fps: 60, drawCalls: 1, triangles: 1, visibleChunks: 1, totalChunks: 1, camera: [0.01, 5, -2] },
    })));
    const readout = holder.querySelector<HTMLElement>(".status-camera")!;
    expect(readout.textContent).toBe("相机 X0.0Y2.0Z5.0");
    expect(readout.getAttribute("aria-label")).toBe("相机位置 X 0.0，Y 2.0，Z 5.0");
    expect(readout.title).toContain("Z 为高度");
  });
});
