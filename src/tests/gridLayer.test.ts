import { LineSegments, Scene } from "three";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { gridForMapSize } from "../data/mapGrid";
import { EditGizmos } from "../scene/edit/EditGizmos";
import { GridLayer } from "../scene/helpers/GridLayer";
import { useViewPreferencesStore } from "../state/viewPreferencesStore";

beforeAll(() => {
  // EditGizmos also creates region-axis labels. They are unrelated to the grid
  // and already tolerate a missing 2D context; quiet jsdom's warning here.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

describe("build grid visibility", () => {
  it("starts disabled in UI state and the scene layer", () => {
    expect(useViewPreferencesStore.getState().gridVisible).toBe(false);
    const scene = new Scene();
    const layer = new GridLayer(scene);
    expect(scene.children).toHaveLength(1);
    expect(scene.children[0].visible).toBe(false);
    layer.dispose();
  });

  it.each([false, true])("keeps an explicit %s choice when the footprint is rebuilt", (visible) => {
    const scene = new Scene();
    const layer = new GridLayer(scene);
    layer.setVisible(visible);
    layer.setGrid(gridForMapSize(3));
    expect(scene.children).toHaveLength(1);
    expect(scene.children[0].visible).toBe(visible);
    layer.dispose();
  });

  it("keeps the editing layer hidden at height zero while the grid switch is off", () => {
    const scene = new Scene();
    const gizmos = new EditGizmos(scene);
    const grid = gridForMapSize(2);
    gizmos.setVisible(true);
    gizmos.setGridVisible(false);
    for (const height of [6, 0, 4, 0]) {
      gizmos.setBuildPlanes(grid, { 0: 2, 2: height });
      const current = scene.getObjectByName("edit-build-plane-z") as LineSegments;
      expect(current.position.y).toBe(height);
      expect(current.visible).toBe(false);
    }

    const plane = scene.getObjectByName("edit-build-plane-z") as LineSegments;

    gizmos.setGridVisible(true);
    expect(plane.visible).toBe(true);
    gizmos.setGridVisible(false);
    gizmos.setBuildPlanes(gridForMapSize(3), { 0: 2, 2: 0 });
    const rebuilt = scene.getObjectByName("edit-build-plane-z") as LineSegments;
    expect(rebuilt).not.toBe(plane);
    expect(rebuilt.visible).toBe(false);

    gizmos.setBuildPlanes(null, { 0: 2, 2: 0 });
    expect(rebuilt.visible).toBe(false);
    gizmos.setBuildPlanes(gridForMapSize(3), { 0: 2, 2: 0 });
    expect(rebuilt.visible).toBe(false);
    gizmos.dispose();
  });

  it("draws equally weighted exact rectangular grids for both build limiters", () => {
    const scene = new Scene();
    const gizmos = new EditGizmos(scene);
    const grid = { x: 20, y: 6, z: 3 };
    gizmos.setVisible(true);
    gizmos.setGridVisible(true);
    gizmos.setBuildPlanes(grid, { 0: 4, 2: 2 });

    const plane = scene.getObjectByName("edit-build-plane-x") as LineSegments;
    const horizontal = scene.getObjectByName("edit-build-plane-z") as LineSegments;
    const verticalPositions = plane.geometry.getAttribute("position");
    const horizontalPositions = horizontal.geometry.getAttribute("position");
    expect(plane).toBeInstanceOf(LineSegments);
    expect(horizontal).toBeInstanceOf(LineSegments);
    expect(plane.position.toArray()).toEqual([-4, 0, 0]);
    expect(horizontal.position.toArray()).toEqual([0, 2, 0]);
    expect(plane.visible).toBe(true);
    expect(horizontal.visible).toBe(true);
    const opacityOf = (object: LineSegments) => (
      Array.isArray(object.material) ? object.material[0].opacity : object.material.opacity
    );
    expect(opacityOf(plane)).toBe(opacityOf(horizontal));
    expect(verticalPositions.count).toBe(2 * ((grid.z + 1) + (grid.y + 1)));
    expect(Array.from({ length: verticalPositions.count }, (_, index) => verticalPositions.getY(index))
      .every((value) => value >= 0 && value <= grid.z)).toBe(true);
    expect(Array.from({ length: verticalPositions.count }, (_, index) => verticalPositions.getZ(index))
      .every((value) => value >= -grid.y && value <= 0)).toBe(true);
    expect(horizontalPositions.count).toBe(2 * ((grid.x + 1) + (grid.y + 1)));
    expect(Array.from({ length: horizontalPositions.count }, (_, index) => horizontalPositions.getX(index))
      .every((value) => value >= -grid.x && value <= 0)).toBe(true);
    expect(Array.from({ length: horizontalPositions.count }, (_, index) => horizontalPositions.getY(index))
      .every((value) => value === 0)).toBe(true);
    expect(Array.from({ length: horizontalPositions.count }, (_, index) => horizontalPositions.getZ(index))
      .every((value) => value >= -grid.y && value <= 0)).toBe(true);
    gizmos.dispose();
  });
});
