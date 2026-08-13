import { GridHelper, Scene } from "three";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { gridForMapSize } from "../data/mapGrid";
import { EditGizmos } from "../scene/edit/EditGizmos";
import { GridLayer } from "../scene/helpers/GridLayer";
import { useViewerStore } from "../state/viewerStore";

beforeAll(() => {
  // EditGizmos also creates region-axis labels. They are unrelated to the grid
  // and already tolerate a missing 2D context; quiet jsdom's warning here.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

describe("build grid visibility", () => {
  it("preserves the existing enabled default in UI state and the scene layer", () => {
    expect(useViewerStore.getState().gridVisible).toBe(true);
    const scene = new Scene();
    const layer = new GridLayer(scene);
    expect(scene.children).toHaveLength(1);
    expect(scene.children[0].visible).toBe(true);
    layer.dispose();
  });

  it("keeps an explicit visibility choice when the footprint is rebuilt", () => {
    const scene = new Scene();
    const layer = new GridLayer(scene);
    layer.setVisible(false);
    layer.setGrid(gridForMapSize(3));
    expect(scene.children).toHaveLength(1);
    expect(scene.children[0].visible).toBe(false);
    layer.dispose();
  });

  it("keeps the editing layer hidden at height zero while the grid switch is off", () => {
    const scene = new Scene();
    const gizmos = new EditGizmos(scene);
    const grid = gridForMapSize(2);
    gizmos.setVisible(true);
    gizmos.setGridVisible(false);
    for (const height of [6, 0, 4, 0]) {
      gizmos.setBuildPlane(grid, height);
      const current = scene.getObjectByProperty("type", "GridHelper") as GridHelper;
      expect(current.position.y).toBe(height);
      expect(current.visible).toBe(false);
    }

    const plane = scene.getObjectByProperty("type", "GridHelper") as GridHelper;

    gizmos.setGridVisible(true);
    expect(plane.visible).toBe(true);
    gizmos.setGridVisible(false);
    gizmos.setBuildPlane(gridForMapSize(3), 0);
    const rebuilt = scene.getObjectByProperty("type", "GridHelper") as GridHelper;
    expect(rebuilt).not.toBe(plane);
    expect(rebuilt.visible).toBe(false);
    gizmos.dispose();
  });
});
