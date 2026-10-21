// 中文：建造网格辅助层，按地图尺寸生成每格一条线。
import { GridHelper, Scene } from "three";
import { footprintOf, gridForMapSize, type MapGrid } from "../../data/mapGrid";

/** Sunk just under the build plane, so a block resting on zero is not z-fought. */
const GRID_Y = -0.005;
const LINE_COLOR = 0x526574;
const MINOR_COLOR = 0x26313b;

/**
 * One line per cell over the buildable footprint.
 *
 * It is sized and placed from the map's own grid rather than fixed, which it
 * used to be: a `GridHelper(256, 256)` sits at the origin and reaches half a
 * map in every direction, so on the 256-cell footprint it covered one quadrant
 * of the map and hung the other three off the far side. Cell `(cx, cy)` spans
 * `x in [-(cx+1), -cx]` and `z in [-(cy+1), -cy]`, so a grid of N cells runs
 * from -N to 0 and is centred half a map back from the origin.
 */
// 中文：网格辅助线的创建、按地图尺寸重建与显隐。
export class GridLayer {
  private grid: GridHelper;
  private visible = false;
  private footprint = 0;

  constructor(private readonly scene: Scene) {
    this.grid = this.build(gridForMapSize(2));
  }

  /**
   * Match the grid to a map's footprint.
   *
   * `GridHelper` is square and so is every footprint the game ships, so the
   * longer side decides; a rectangular one would simply overhang on the short
   * axis rather than leave part of the map unmarked.
   */
  // 中文：匹配地图尺寸；尺寸不变时只平移不重建。
  setGrid(grid: MapGrid): void {
    const rect = footprintOf(grid);
    if (Math.max(rect.width, rect.depth) === this.footprint) {
      this.grid.position.set(rect.centerX, GRID_Y, rect.centerZ);
      return;
    }
    this.disposeGrid();
    this.grid = this.build(grid);
  }

  private build(grid: MapGrid): GridHelper {
    const rect = footprintOf(grid);
    this.footprint = Math.max(rect.width, rect.depth);
    const helper = new GridHelper(this.footprint, this.footprint, LINE_COLOR, MINOR_COLOR);
    helper.position.set(rect.centerX, GRID_Y, rect.centerZ);
    helper.visible = this.visible;
    this.scene.add(helper);
    return helper;
  }

  setVisible(value: boolean): void {
    this.visible = value;
    this.grid.visible = value;
  }

  private disposeGrid(): void {
    this.grid.parent?.remove(this.grid);
    this.grid.geometry.dispose();
    const materials = Array.isArray(this.grid.material) ? this.grid.material : [this.grid.material];
    materials.forEach((material) => material.dispose());
  }

  dispose(): void {
    this.disposeGrid();
  }
}
