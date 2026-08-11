/**
 * The buildable grid, shared by everything that places an actor.
 *
 * One cell is one metre, and the four footprints are the game's own, from
 * `MapSizeArray` in `paks/PM/Plugins/UGC/Config/DefaultUGC.ini`. Height is not
 * a function of the chosen size: `MapSizeArray` declares a footprint only, and
 * the large sample map reaches cell 127 vertically just as it does
 * horizontally, so the limit is per axis rather than one scalar.
 *
 * This lives outside `tools/imageMap` because the editor needs the same numbers
 * for placement bounds; `paintBlocks` re-exports it so the generators are
 * unaffected.
 */

/** Cells along X and Y for each `EUGCMapSizeByTile` value. */
export const MAP_SIZE_CELLS: Record<number, number> = { 0: 64, 1: 96, 2: 128, 3: 256 };
export const FALLBACK_MAP_CELLS = 128;

/** Cells along Z -- the build height, the same for every map size. */
export const MAP_HEIGHT_CELLS = 128;

/** The buildable grid, per axis. Z is the build height, not the footprint. */
export interface MapGrid {
  x: number;
  y: number;
  z: number;
}

/** Cells along X and Y. Use `gridForMapSize` when the height matters too. */
export function cellsForMapSize(mapSize: number): number {
  return MAP_SIZE_CELLS[mapSize] ?? FALLBACK_MAP_CELLS;
}

export function gridForMapSize(mapSize: number): MapGrid {
  const footprint = cellsForMapSize(mapSize);
  return { x: footprint, y: footprint, z: MAP_HEIGHT_CELLS };
}

/** The buildable footprint as a rectangle, in the scene's own metres. */
export interface Footprint {
  /** Centre of the footprint on the scene's horizontal axes. */
  centerX: number;
  centerZ: number;
  width: number;
  depth: number;
}

/**
 * Where a map's cells actually are, for anything that has to cover them.
 *
 * Cell `(cx, cy, _)` spans `x in [-(cx+1), -cx]` and `z in [-(cy+1), -cy]`, so
 * a grid of N by N cells covers `[-N, 0]` on both axes and is centred half a
 * grid back from the origin -- it does *not* straddle it.
 *
 * Shared by the build-grid helper and the previewed ground, which is the point:
 * two answers to "where is the map" that disagree by half a map is exactly the
 * bug this replaced.
 */
export function footprintOf(grid: MapGrid): Footprint {
  return { centerX: -grid.x / 2, centerZ: -grid.y / 2, width: grid.x, depth: grid.y };
}

export const MAP_SIZE_LABELS: Record<number, string> = {
  0: "小型",
  1: "中型",
  2: "大型",
  3: "超大",
};

export function mapSizeLabel(mapSize: number): string {
  const label = MAP_SIZE_LABELS[mapSize];
  const { x, y, z } = gridForMapSize(mapSize);
  const grid = `${x} × ${y} × ${z} 格`;
  return label ? `${label}（${grid}）` : `未知尺寸 ${mapSize}（按 ${grid} 处理）`;
}
