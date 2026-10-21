// 中文：笔刷足迹、间距采样与跨单元插值的纯函数集合。
import { MAP_SIZE_CELLS, type MapGrid } from "../data/mapGrid";
import { withinGrid, type Cell, type CellBox } from "./cells";

// 中文：手势可覆盖多个单元的三种工具。
/** The three editor tools whose gesture can cover more than one cell. */
export type BrushTool = "place" | "paint" | "erase";

// 中文：按下时固定在平面上（或体积内）的笔刷足迹形状。
/** A brush footprint on the plane fixed when the pointer goes down. */
export type BrushShape = "point" | "square" | "circle";

/** Whether a non-point footprint stays on the hit plane or expands through all three axes. */
export type BrushDimension = "plane" | "volume";

/** Which part of consecutive footprints the editable spacing value measures. */
export type BrushSpacingMode = "edge" | "center";

/** What placement does when part of its footprint is already occupied. */
export type PlaceBrushPolicy = "replace" | "gaps";

/** Whether a placement footprint writes every cell or only its boundary. */
export type BrushFillPattern = "solid" | "shell";

export type PlaneAxis = 0 | 1 | 2;

// 中文：单个工具的笔刷形状、尺寸、间距与连续性设置。
export interface BrushSettings {
  shape: BrushShape;
  /** `volume` interprets square/circle as a cube/sphere. Point always remains one cell. */
  dimension: BrushDimension;
  /** Footprint diameter. Always an odd integer centred on the anchor cell. */
  size: number;
  /** Whether `spacing` measures the footprint edge or its anchor centre. */
  spacingMode: BrushSpacingMode;
  /** Editable grid distance in the selected spacing mode. */
  spacing: number;
  /** Whether holding and moving the pointer keeps applying the brush. */
  continuous: boolean;
}

const MAX_SUPPORTED_MAP_CELLS = Math.max(...Object.values(MAP_SIZE_CELLS));

export const MIN_BRUSH_SIZE = 1;
/** Largest centred odd footprint supported by any configured map. */
export const MAX_BRUSH_SIZE = MAX_SUPPORTED_MAP_CELLS - 1;
export const MIN_BRUSH_SPACING = 1;
export const MAX_BRUSH_SPACING = MAX_SUPPORTED_MAP_CELLS;

/**
 * Point-count threshold for choosing the map-clipped interpolation algorithm.
 * It changes allocation strategy only; both paths return every relevant cell.
 */
export const BRUSH_DIRECT_SEGMENT_THRESHOLD = 2048;

/** Detailed per-cell outlines above this size use a fixed-cost aggregate shape. */
export const MAX_DETAILED_BRUSH_PREVIEW_CELLS = 4096;

export const DEFAULT_PLACE_BRUSH_POLICY: PlaceBrushPolicy = "replace";

/**
 * Defaults are stated per tool even while they intentionally match.
 *
 * A one-cell continuous stroke is the editor's behaviour before brushes, so
 * adopting these settings cannot silently turn an old paint or erase gesture
 * into a larger operation. Each tool can subsequently persist independently.
 */
export const DEFAULT_BRUSH_SETTINGS: Readonly<Record<BrushTool, Readonly<BrushSettings>>> = {
  place: Object.freeze({ shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true }),
  paint: Object.freeze({ shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true }),
  erase: Object.freeze({ shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true }),
};

const BRUSH_SHAPES: readonly BrushShape[] = ["point", "square", "circle"];
const BRUSH_DIMENSIONS: readonly BrushDimension[] = ["plane", "volume"];
const BRUSH_SPACING_MODES: readonly BrushSpacingMode[] = ["edge", "center"];

// 中文：返回可变副本，供状态仓库或表单草稿使用。
/** A mutable copy, suitable for a store or form draft. */
export function defaultBrushSettings(tool: BrushTool): BrushSettings {
  return { ...DEFAULT_BRUSH_SETTINGS[tool] };
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  return Math.min(max, Math.max(min, Math.round(finiteNumber(value, fallback))));
}

function normalizeBrushSize(value: unknown, fallback: number, max = MAX_BRUSH_SIZE): number {
  const requestedMax = Math.min(MAX_BRUSH_SIZE, Math.max(MIN_BRUSH_SIZE, Math.floor(max)));
  const legalMax = requestedMax % 2 === 0 ? requestedMax - 1 : requestedMax;
  const clamped = Math.min(legalMax, Math.max(MIN_BRUSH_SIZE, finiteNumber(value, fallback)));
  // Valid sizes are 1, 3, ... max. Half-way values (including even integers)
  // round upwards, matching an ordinary range control stepped from one.
  return 1 + 2 * Math.round((clamped - 1) / 2);
}

export function normalizeBrushSpacing(
  value: unknown,
  fallback = MIN_BRUSH_SPACING,
  max = MAX_BRUSH_SPACING,
): number {
  return clampInteger(value, MIN_BRUSH_SPACING, Math.min(MAX_BRUSH_SPACING, Math.max(1, max)), fallback);
}

export interface BrushLimits {
  size: number;
  spacing: number;
}

/** Numeric limits for the open map; a centred footprint must have an odd size. */
// 中文：按地图尺寸计算笔刷尺寸与间距上限。
export function brushLimitsForGrid(grid: MapGrid): BrushLimits {
  const extent = Math.max(1, grid.x, grid.y, grid.z);
  return {
    size: Math.min(MAX_BRUSH_SIZE, extent % 2 === 0 ? extent - 1 : extent),
    spacing: Math.min(MAX_BRUSH_SPACING, extent),
  };
}

/** Keep a persisted large-map brush usable without letting it exceed this map. */
export function brushSettingsForGrid(settings: BrushSettings, grid: MapGrid): BrushSettings {
  const limits = brushLimitsForGrid(grid);
  const normalized = normalizeBrushSettings(settings);
  const size = normalizeBrushSize(normalized.size, MIN_BRUSH_SIZE, limits.size);
  return transitionBrushSettings(normalized, { size }, limits.spacing);
}

function brushDiameter(settings: Pick<BrushSettings, "shape" | "size">): number {
  return settings.shape === "point" ? 1 : settings.size;
}

/**
 * Repair settings read from persistence or assembled by a partially mounted UI.
 * Unknown fields use this tool's defaults; numeric fields are rounded and
 * clamped so all geometry functions receive a valid finite configuration.
 */
// 中文：把外部输入归一化为合法的笔刷设置。
export function normalizeBrushSettings(
  settings: Partial<BrushSettings> | null | undefined,
  tool: BrushTool = "place",
): BrushSettings {
  const defaults = DEFAULT_BRUSH_SETTINGS[tool];
  const shape = BRUSH_SHAPES.includes(settings?.shape as BrushShape)
    ? settings?.shape as BrushShape
    : defaults.shape;
  const dimension = BRUSH_DIMENSIONS.includes(settings?.dimension as BrushDimension)
    ? settings?.dimension as BrushDimension
    : defaults.dimension;
  const spacingMode = BRUSH_SPACING_MODES.includes(settings?.spacingMode as BrushSpacingMode)
    ? settings?.spacingMode as BrushSpacingMode
    : defaults.spacingMode;
  return {
    shape,
    dimension,
    size: normalizeBrushSize(settings?.size, defaults.size),
    spacingMode,
    spacing: normalizeBrushSpacing(settings?.spacing, defaults.spacing),
    continuous: typeof settings?.continuous === "boolean" ? settings.continuous : defaults.continuous,
  };
}

/**
 * Apply an interactive settings change while retaining the same outer clearance.
 *
 * Edge spacing already stays stable when the footprint grows. Centre spacing
 * must move by the diameter delta to describe that same clearance. Switching
 * modes is the same conversion in the other direction. An explicitly supplied
 * spacing is always the user's new source value and therefore wins.
 */
// 中文：应用设置补丁；未显式改间距时保持足迹间距比例。
export function transitionBrushSettings(
  settings: BrushSettings,
  patch: Partial<BrushSettings>,
  maxSpacing = MAX_BRUSH_SPACING,
): BrushSettings {
  const before = normalizeBrushSettings(settings);
  const after = normalizeBrushSettings({ ...before, ...patch });
  let spacing = after.spacing;

  if (!Object.prototype.hasOwnProperty.call(patch, "spacing")) {
    const beforeDiameter = brushDiameter(before);
    const afterDiameter = brushDiameter(after);
    const outerClearance = before.spacingMode === "edge"
      ? before.spacing
      : before.spacing - (beforeDiameter - 1);
    spacing = after.spacingMode === "edge"
      ? outerClearance
      : outerClearance + afterDiameter - 1;
  }

  return {
    ...after,
    spacing: normalizeBrushSpacing(spacing, after.spacing, maxSpacing),
  };
}

export function normalizePlaceBrushPolicy(value: unknown): PlaceBrushPolicy {
  return value === "gaps" || value === "replace" ? value : DEFAULT_PLACE_BRUSH_POLICY;
}

/** The two cell axes a brush may change while `planeAxis` stays fixed. */
export function brushPlaneAxes(planeAxis: PlaneAxis): readonly [PlaneAxis, PlaneAxis] {
  if (planeAxis === 0) return [1, 2];
  if (planeAxis === 1) return [0, 2];
  return [0, 1];
}

function gridExtent(grid: MapGrid, axis: PlaneAxis): number {
  return axis === 0 ? grid.x : axis === 1 ? grid.y : grid.z;
}

function cellWithPlaneCoordinates(
  planeAxis: PlaneAxis,
  planeValue: number,
  first: number,
  second: number,
): Cell {
  const axes = brushPlaneAxes(planeAxis);
  const cell: Cell = [0, 0, 0];
  cell[planeAxis] = planeValue;
  cell[axes[0]] = first;
  cell[axes[1]] = second;
  return cell;
}

function copyOnPlane(cell: Cell, planeAxis: PlaneAxis, planeValue: number): Cell {
  const copy: Cell = [cell[0], cell[1], cell[2]];
  copy[planeAxis] = planeValue;
  return copy;
}

function uniqueCellKey(cell: Cell): string {
  // Brush anchors can temporarily sit outside the map, so the bounded packing
  // used by the model's occupancy index is not an injective key here.
  return `${cell[0]},${cell[1]},${cell[2]}`;
}

/** Stable across pointer events, including temporary cells outside the map. */
export function brushCellKey(cell: Cell): string {
  return uniqueCellKey(cell);
}

/** Cells already affected during one pointer press, shared across its samples. */
export class BrushCellTracker {
  private readonly seen = new Set<string>();

  take(cells: readonly Cell[]): Cell[] {
    const novel: Cell[] = [];
    for (const cell of cells) {
      const key = uniqueCellKey(cell);
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      novel.push(cell);
    }
    return novel;
  }

  reset(): void {
    this.seen.clear();
  }
}

function clippedOffsetRange(anchor: Cell, axis: PlaneAxis, radius: number, grid?: MapGrid | null): [number, number] {
  if (!grid) return [-radius, radius];
  return [
    Math.max(-radius, -anchor[axis]),
    Math.min(radius, gridExtent(grid, axis) - 1 - anchor[axis]),
  ];
}

// 中文：只遍历被裁剪后的足迹表面，避免先展开内部。
/**
 * Visit only the clipped footprint boundary without first expanding its interior.
 *
 * Every boundary cell is an endpoint of at least one axis-aligned line through
 * the footprint. Sweeping those lines makes square/cube and circle/sphere shells
 * proportional to their surface area, which matters for map-scale brushes.
 */
function forEachBrushShellCell(
  anchor: Cell,
  planeAxis: PlaneAxis,
  settings: BrushSettings,
  grid: MapGrid | null | undefined,
  visit: (cell: Cell) => void,
): void {
  if (settings.shape === "point") {
    if (!grid || withinGrid(anchor, grid)) visit([...anchor]);
    return;
  }
  if (
    settings.dimension === "plane"
    && grid
    && (anchor[planeAxis] < 0 || anchor[planeAxis] >= gridExtent(grid, planeAxis))
  ) return;

  const radius = (settings.size - 1) / 2;
  const radiusSquared = radius * radius;
  const affectedAxes: readonly PlaneAxis[] = settings.dimension === "volume"
    ? [0, 1, 2]
    : brushPlaneAxes(planeAxis);
  const ranges: [[number, number], [number, number], [number, number]] = [
    clippedOffsetRange(anchor, 0, radius, grid),
    clippedOffsetRange(anchor, 1, radius, grid),
    clippedOffsetRange(anchor, 2, radius, grid),
  ];
  if (affectedAxes.some((axis) => ranges[axis][0] > ranges[axis][1])) return;

  const offsets: Cell = [0, 0, 0];
  const emitted = new Set<string>();
  const emit = () => {
    const cell: Cell = [
      anchor[0] + offsets[0],
      anchor[1] + offsets[1],
      anchor[2] + offsets[2],
    ];
    const key = uniqueCellKey(cell);
    if (emitted.has(key)) return;
    emitted.add(key);
    visit(cell);
  };
  const emitLineEnds = (axis: PlaneAxis) => {
    let halfWidth = radius;
    if (settings.shape === "circle") {
      let crossDistanceSquared = 0;
      for (const otherAxis of affectedAxes) {
        if (otherAxis !== axis) crossDistanceSquared += offsets[otherAxis] ** 2;
      }
      const remaining = radiusSquared - crossDistanceSquared;
      if (remaining < 0) return;
      halfWidth = Math.floor(Math.sqrt(remaining));
    }
    const lower = Math.max(ranges[axis][0], -halfWidth);
    const upper = Math.min(ranges[axis][1], halfWidth);
    if (lower > upper) return;
    offsets[axis] = lower;
    emit();
    if (upper !== lower) {
      offsets[axis] = upper;
      emit();
    }
  };

  for (const boundaryAxis of affectedAxes) {
    const crossAxes = affectedAxes.filter((axis) => axis !== boundaryAxis);
    if (crossAxes.length === 1) {
      const crossAxis = crossAxes[0];
      for (let value = ranges[crossAxis][0]; value <= ranges[crossAxis][1]; value += 1) {
        offsets[crossAxis] = value;
        emitLineEnds(boundaryAxis);
      }
      continue;
    }
    const firstAxis = crossAxes[0];
    const secondAxis = crossAxes[1];
    for (let first = ranges[firstAxis][0]; first <= ranges[firstAxis][1]; first += 1) {
      offsets[firstAxis] = first;
      for (let second = ranges[secondAxis][0]; second <= ranges[secondAxis][1]; second += 1) {
        offsets[secondAxis] = second;
        emitLineEnds(boundaryAxis);
      }
    }
  }
}

/** Whether at least one discrete footprint cell lies inside this map. */
function brushFootprintIntersectsGrid(
  anchor: Cell,
  planeAxis: PlaneAxis,
  settings: BrushSettings,
  grid: MapGrid,
): boolean {
  if (settings.shape === "point") return withinGrid(anchor, grid);

  const radius = (settings.size - 1) / 2;
  const affectedAxes: readonly PlaneAxis[] = settings.dimension === "volume"
    ? [0, 1, 2]
    : brushPlaneAxes(planeAxis);
  if (settings.dimension === "plane" && (anchor[planeAxis] < 0 || anchor[planeAxis] >= gridExtent(grid, planeAxis))) {
    return false;
  }

  let nearestDistanceSquared = 0;
  for (const axis of affectedAxes) {
    const minimum = Math.max(-radius, -anchor[axis]);
    const maximum = Math.min(radius, gridExtent(grid, axis) - 1 - anchor[axis]);
    if (minimum > maximum) return false;
    if (settings.shape === "circle") {
      const nearest = minimum > 0 ? minimum : maximum < 0 ? maximum : 0;
      nearestDistanceSquared += nearest * nearest;
    }
  }
  return settings.shape === "square" || nearestDistanceSquared <= radius * radius;
}

/**
 * Visit a footprint directly inside its clipped ranges.
 *
 * This deliberately does not cache a full offset array. A map-wide cube can
 * contain millions of cells; retaining that array after one hover would turn a
 * legitimate large numeric limit into a permanent memory leak.
 */
function forEachBrushCell(
  anchor: Cell,
  planeAxis: PlaneAxis,
  settings: BrushSettings,
  grid: MapGrid | null | undefined,
  fillPattern: BrushFillPattern,
  visit: (cell: Cell) => void,
): void {
  if (fillPattern === "shell") {
    forEachBrushShellCell(anchor, planeAxis, settings, grid, visit);
    return;
  }
  if (settings.shape === "point") {
    if (!grid || withinGrid(anchor, grid)) visit([...anchor]);
    return;
  }

  const radius = (settings.size - 1) / 2;
  const radiusSquared = radius * radius;
  if (settings.dimension === "volume") {
    const [minX, maxX] = clippedOffsetRange(anchor, 0, radius, grid);
    const [minY, maxY] = clippedOffsetRange(anchor, 1, radius, grid);
    const [minZ, maxZ] = clippedOffsetRange(anchor, 2, radius, grid);
    for (let x = minX; x <= maxX; x += 1) {
      for (let y = minY; y <= maxY; y += 1) {
        for (let z = minZ; z <= maxZ; z += 1) {
          if (settings.shape === "circle" && x * x + y * y + z * z > radiusSquared) continue;
          visit([anchor[0] + x, anchor[1] + y, anchor[2] + z]);
        }
      }
    }
    return;
  }

  if (grid && (anchor[planeAxis] < 0 || anchor[planeAxis] >= grid[planeAxis === 0 ? "x" : planeAxis === 1 ? "y" : "z"])) return;
  const axes = brushPlaneAxes(planeAxis);
  const [minFirst, maxFirst] = clippedOffsetRange(anchor, axes[0], radius, grid);
  const [minSecond, maxSecond] = clippedOffsetRange(anchor, axes[1], radius, grid);
  for (let first = minFirst; first <= maxFirst; first += 1) {
    for (let second = minSecond; second <= maxSecond; second += 1) {
      if (settings.shape === "circle" && first * first + second * second > radiusSquared) continue;
      const cell = [...anchor] as Cell;
      cell[axes[0]] += first;
      cell[axes[1]] += second;
      visit(cell);
    }
  }
}

/** Conservative count used to choose a bounded preview before expanding cells. */
// 中文：足迹单元数的上界，用于预分配与限额判断。
export function brushFootprintCellUpperBound(settings: BrushSettings): number {
  const normalized = normalizeBrushSettings(settings);
  if (normalized.shape === "point") return 1;
  return normalized.dimension === "volume"
    ? normalized.size ** 3
    : normalized.size ** 2;
}

/** Conservative clipped extent used when a detailed per-cell preview is too large. */
export function brushCellBounds(
  anchor: Cell,
  planeAxis: PlaneAxis,
  settings: BrushSettings,
  grid?: MapGrid | null,
): CellBox | null {
  const normalized = normalizeBrushSettings(settings);
  const radius = normalized.shape === "point" ? 0 : (normalized.size - 1) / 2;
  const min = [...anchor] as Cell;
  const max = [...anchor] as Cell;
  const axes: readonly PlaneAxis[] = normalized.shape !== "point" && normalized.dimension === "volume"
    ? [0, 1, 2]
    : normalized.shape === "point" ? [] : brushPlaneAxes(planeAxis);
  for (const axis of axes) {
    min[axis] -= radius;
    max[axis] += radius;
  }
  if (!grid) return { min, max };
  const extents: readonly [number, number, number] = [grid.x, grid.y, grid.z];
  for (const axis of [0, 1, 2] as const) {
    min[axis] = Math.max(0, min[axis]);
    max[axis] = Math.min(extents[axis] - 1, max[axis]);
    if (min[axis] > max[axis]) return null;
  }
  return { min, max };
}

/** Placement rejects an invalid centre instead of admitting its clipped fringe. */
export function placementBrushCellBounds(
  anchor: Cell,
  planeAxis: PlaneAxis,
  settings: BrushSettings,
  grid: MapGrid,
): CellBox | null {
  return withinGrid(anchor, grid) ? brushCellBounds(anchor, planeAxis, settings, grid) : null;
}

/**
 * Expand one anchor into a discrete footprint on a cell plane.
 *
 * A circle includes offsets whose cell centres are no farther than
 * `(size - 1) / 2` from the anchor. Thus size 3 is the useful five-cell cross,
 * while a square of the same size contains all nine cells. `point` always
 * names exactly its anchor and deliberately ignores size.
 */
export function brushCells(
  anchor: Cell,
  planeAxis: PlaneAxis,
  settings: BrushSettings,
  grid?: MapGrid | null,
  fillPattern: BrushFillPattern = "solid",
): Cell[] {
  const normalized = normalizeBrushSettings(settings);
  const cells: Cell[] = [];
  forEachBrushCell(anchor, planeAxis, normalized, grid, fillPattern, (cell) => cells.push(cell));
  return cells;
}

/** Expand several brush anchors, preserving first-seen order and removing overlap. */
export function brushCellsForAnchors(
  anchors: readonly Cell[],
  planeAxis: PlaneAxis,
  settings: BrushSettings,
  grid?: MapGrid | null,
  fillPattern: BrushFillPattern = "solid",
): Cell[] {
  const normalized = normalizeBrushSettings(settings);
  const cells: Cell[] = [];
  const seen = new Set<string>();
  for (const anchor of anchors) {
    forEachBrushCell(anchor, planeAxis, normalized, grid, fillPattern, (cell) => {
      const key = uniqueCellKey(cell);
      if (seen.has(key)) return;
      seen.add(key);
      cells.push(cell);
    });
  }
  return cells;
}

/**
 * Expand only placement anchors whose centres are legal map cells.
 *
 * Filtering before footprint expansion matters at an edge: an invalid centre
 * can still have a clipped square or cube inside the map, but placement treats
 * that centre as a miss. Those cells must not be consumed by the stroke-wide
 * tracker before the pointer reaches a legal anchor.
 */
export function placementBrushCellsForAnchors(
  anchors: readonly Cell[],
  planeAxis: PlaneAxis,
  settings: BrushSettings,
  grid: MapGrid,
  fillPattern: BrushFillPattern = "solid",
): Cell[] {
  return brushCellsForAnchors(
    anchors.filter((anchor) => withinGrid(anchor, grid)),
    planeAxis,
    settings,
    grid,
    fillPattern,
  );
}

/**
 * Every cell touched by the segment between two cell centres on one plane.
 *
 * This is a true 2D supercover rather than a thin Bresenham line. When the
 * segment passes exactly through a grid corner, both cells beside that corner
 * and the diagonal cell are included. Reversing the endpoints produces the
 * same sequence in reverse, which keeps stroke behaviour independent of drag
 * direction. A differing `to[planeAxis]` is projected onto `from`'s layer.
 */
export function supercoverLineAnchors(from: Cell, to: Cell, planeAxis: PlaneAxis): Cell[] {
  const axes = brushPlaneAxes(planeAxis);
  const planeValue = from[planeAxis];
  let first = from[axes[0]];
  let second = from[axes[1]];
  const firstEnd = to[axes[0]];
  const secondEnd = to[axes[1]];
  const firstCells = Math.abs(firstEnd - first);
  const secondCells = Math.abs(secondEnd - second);
  const firstStep = Math.sign(firstEnd - first);
  const secondStep = Math.sign(secondEnd - second);
  let firstTaken = 0;
  let secondTaken = 0;
  const cells = [cellWithPlaneCoordinates(planeAxis, planeValue, first, second)];

  while (firstTaken < firstCells || secondTaken < secondCells) {
    // Integer arithmetic makes exact corner crossings exact; a floating-point
    // tMax comparison can choose a side merely because the drag is long.
    const decision = (1 + 2 * firstTaken) * secondCells
      - (1 + 2 * secondTaken) * firstCells;
    if (decision === 0) {
      cells.push(cellWithPlaneCoordinates(planeAxis, planeValue, first + firstStep, second));
      cells.push(cellWithPlaneCoordinates(planeAxis, planeValue, first, second + secondStep));
      first += firstStep;
      second += secondStep;
      firstTaken += 1;
      secondTaken += 1;
      cells.push(cellWithPlaneCoordinates(planeAxis, planeValue, first, second));
    } else if (decision < 0) {
      first += firstStep;
      firstTaken += 1;
      cells.push(cellWithPlaneCoordinates(planeAxis, planeValue, first, second));
    } else {
      second += secondStep;
      secondTaken += 1;
      cells.push(cellWithPlaneCoordinates(planeAxis, planeValue, first, second));
    }
  }
  return cells;
}

interface Fraction {
  numerator: bigint;
  denominator: bigint;
}

interface BoundedSupercover {
  cells: Cell[];
  skippedBefore: boolean;
  skippedAfter: boolean;
}

const ZERO_FRACTION: Fraction = { numerator: 0n, denominator: 1n };
const ONE_FRACTION: Fraction = { numerator: 1n, denominator: 1n };

function fraction(numerator: bigint, denominator: bigint): Fraction {
  return denominator < 0n
    ? { numerator: -numerator, denominator: -denominator }
    : { numerator, denominator };
}

function compareFractions(first: Fraction, second: Fraction): number {
  const left = first.numerator * second.denominator;
  const right = second.numerator * first.denominator;
  return left < right ? -1 : left > right ? 1 : 0;
}

function eventBefore(index: number, total: number, time: Fraction): boolean {
  return (2n * BigInt(index) - 1n) * time.denominator
    < time.numerator * 2n * BigInt(total);
}

function eventAtOrBefore(index: number, total: number, time: Fraction): boolean {
  return (2n * BigInt(index) - 1n) * time.denominator
    <= time.numerator * 2n * BigInt(total);
}

/** Number of this axis's cell-boundary crossings strictly before `time`. */
function eventsBefore(total: number, time: Fraction): number {
  let low = 0;
  let high = total;
  while (low < high) {
    const middle = low + Math.ceil((high - low) / 2);
    if (eventBefore(middle, total, time)) low = middle;
    else high = middle - 1;
  }
  return low;
}

function compareEvents(
  firstIndex: number,
  firstTotal: number,
  secondIndex: number,
  secondTotal: number,
): number {
  const first = (2n * BigInt(firstIndex) - 1n) * BigInt(secondTotal);
  const second = (2n * BigInt(secondIndex) - 1n) * BigInt(firstTotal);
  return first < second ? -1 : first > second ? 1 : 0;
}

function relevantAnchor(
  cell: Cell,
  axes: readonly [PlaneAxis, PlaneAxis],
  radius: number,
  grid: MapGrid,
): boolean {
  return axes.every((axis) => (
    cell[axis] >= -radius
    && cell[axis] <= gridExtent(grid, axis) - 1 + radius
  ));
}

function relevantStrokeCell(
  cell: Cell,
  planeAxis: PlaneAxis,
  freeRadius: number,
  planeRadius: number,
  grid: MapGrid,
): boolean {
  return cell[planeAxis] >= -planeRadius
    && cell[planeAxis] < gridExtent(grid, planeAxis) + planeRadius
    && relevantAnchor(cell, brushPlaneAxes(planeAxis), freeRadius, grid);
}

// 中文：只保留仍可能影响地图内足迹的超覆盖线段部分。
/**
 * The part of a huge supercover that can still put a size-15 footprint on a
 * supported map. Crossing times remain those of the original segment: joining
 * rounded clipped endpoints would change shallow slopes and corner coverage.
 */
function boundedSupercoverLineAnchors(
  from: Cell,
  to: Cell,
  planeAxis: PlaneAxis,
  freeRadius: number,
  planeRadius: number,
  grid: MapGrid,
): BoundedSupercover | null {
  if (from[planeAxis] < -planeRadius || from[planeAxis] >= gridExtent(grid, planeAxis) + planeRadius) return null;
  const axes = brushPlaneAxes(planeAxis);
  let enter = ZERO_FRACTION;
  let exit = ONE_FRACTION;

  for (const axis of axes) {
    const start = from[axis];
    const delta = to[axis] - start;
    const minimum = -freeRadius;
    const maximum = gridExtent(grid, axis) - 1 + freeRadius;
    if (delta === 0) {
      if (start < minimum || start > maximum) return null;
      continue;
    }

    // Cell centres are integral. The union of all relevant cells therefore
    // spans half a cell beyond the first and last relevant centre.
    const doubledStart = 2n * BigInt(start);
    const doubledDelta = 2n * BigInt(delta);
    const atMinimum = fraction(BigInt(2 * minimum - 1) - doubledStart, doubledDelta);
    const atMaximum = fraction(BigInt(2 * maximum + 1) - doubledStart, doubledDelta);
    const axisEnter = compareFractions(atMinimum, atMaximum) <= 0 ? atMinimum : atMaximum;
    const axisExit = compareFractions(atMinimum, atMaximum) <= 0 ? atMaximum : atMinimum;
    if (compareFractions(axisEnter, enter) > 0) enter = axisEnter;
    if (compareFractions(axisExit, exit) < 0) exit = axisExit;
    if (compareFractions(enter, exit) > 0) return null;
  }

  const firstStart = from[axes[0]];
  const secondStart = from[axes[1]];
  const firstEnd = to[axes[0]];
  const secondEnd = to[axes[1]];
  const firstCells = Math.abs(firstEnd - firstStart);
  const secondCells = Math.abs(secondEnd - secondStart);
  const firstStep = Math.sign(firstEnd - firstStart);
  const secondStep = Math.sign(secondEnd - secondStart);
  let firstTaken = eventsBefore(firstCells, enter);
  let secondTaken = eventsBefore(secondCells, enter);
  let first = firstStart + firstStep * firstTaken;
  let second = secondStart + secondStep * secondTaken;
  const cells: Cell[] = [];
  const append = (nextFirst: number, nextSecond: number) => {
    const cell = cellWithPlaneCoordinates(planeAxis, from[planeAxis], nextFirst, nextSecond);
    if (relevantAnchor(cell, axes, freeRadius, grid)) cells.push(cell);
  };

  append(first, second);
  while (firstTaken < firstCells || secondTaken < secondCells) {
    const canTakeFirst = firstTaken < firstCells
      && eventAtOrBefore(firstTaken + 1, firstCells, exit);
    const canTakeSecond = secondTaken < secondCells
      && eventAtOrBefore(secondTaken + 1, secondCells, exit);
    if (!canTakeFirst && !canTakeSecond) break;

    const decision = canTakeFirst && canTakeSecond
      ? compareEvents(firstTaken + 1, firstCells, secondTaken + 1, secondCells)
      : canTakeFirst ? -1 : 1;
    if (decision === 0) {
      append(first + firstStep, second);
      append(first, second + secondStep);
      first += firstStep;
      second += secondStep;
      firstTaken += 1;
      secondTaken += 1;
      append(first, second);
    } else if (decision < 0) {
      first += firstStep;
      firstTaken += 1;
      append(first, second);
    } else {
      second += secondStep;
      secondTaken += 1;
      append(first, second);
    }
  }

  return {
    cells,
    skippedBefore: compareFractions(enter, ZERO_FRACTION) > 0,
    skippedAfter: compareFractions(exit, ONE_FRACTION) < 0,
  };
}

/**
 * Incremental anchor interpolation for one pointer-down stroke.
 *
 * The first push always returns its cell. Later pushes fill the segment from
 * the previous pointer cell and emit only when the selected edge or centre
 * distance has been reached from the preceding footprint. An anchor is returned
 * at most once until reset, including after reversals.
 */
export function brushAnchorSpacing(settings: BrushSettings): number {
  const normalized = normalizeBrushSettings(settings);
  return normalized.spacingMode === "center"
    ? normalized.spacing
    : brushDiameter(normalized) - 1 + normalized.spacing;
}

const DISK_ROW_HALF_WIDTHS = new Map<number, readonly number[]>();

function diskRowHalfWidths(radius: number): readonly number[] {
  const cached = DISK_ROW_HALF_WIDTHS.get(radius);
  if (cached) return cached;
  const widths = Array.from({ length: 2 * radius + 1 }, (_, index) => {
    const row = index - radius;
    return Math.floor(Math.sqrt(radius * radius - row * row));
  });
  DISK_ROW_HALF_WIDTHS.set(radius, widths);
  return widths;
}

/** Whether two discrete cell-centred disks are closer than the requested gap. */
function diskFootprintsTooClose(
  firstDistance: number,
  secondDistance: number,
  radius: number,
  spacing: number,
): boolean {
  const rowWidths = diskRowHalfWidths(radius);
  const gapRadius = spacing - 1;
  const horizontalDistance = Math.abs(firstDistance);
  const verticalDistance = Math.abs(secondDistance);

  for (let row = -radius; row <= radius; row += 1) {
    // A row of the translated disk may differ by at most `gapRadius` and still
    // put a pair of cells closer than `spacing` in the Chebyshev grid metric.
    const translatedMinimum = Math.max(-radius, row - verticalDistance - gapRadius);
    const translatedMaximum = Math.min(radius, row - verticalDistance + gapRadius);
    if (translatedMinimum > translatedMaximum) continue;
    const widestTranslatedRow = translatedMinimum > 0
      ? translatedMinimum
      : translatedMaximum < 0 ? translatedMaximum : 0;
    if (
      horizontalDistance
      <= rowWidths[row + radius] + rowWidths[widestTranslatedRow + radius] + gapRadius
    ) return true;
  }
  return false;
}

// 中文：沿指针路径插值并按间距输出落笔锚点，同一锚点只输出一次。
export class BrushStrokeSampler {
  readonly planeAxis: PlaneAxis;
  readonly spacing: number;
  readonly spacingMode: BrushSpacingMode;
  readonly anchorSpacing: number;
  private readonly grid: MapGrid;
  private readonly tool: BrushTool;
  private readonly settings: BrushSettings;
  private readonly footprintRadius: number;
  private readonly footprintShape: BrushShape;
  private readonly relevanceRadius: number;
  private readonly planeRelevanceRadius: number;
  private lastCell: Cell | null = null;
  private planeValue: number | null = null;
  private lastSpacingAnchor: Cell | null = null;
  private readonly emitted = new Set<string>();

  constructor(
    planeAxis: PlaneAxis,
    settingsOrSpacing: BrushSettings | number,
    grid: MapGrid,
    tool: BrushTool = "paint",
  ) {
    this.planeAxis = planeAxis;
    const settings = typeof settingsOrSpacing === "number"
      ? { ...defaultBrushSettings("place"), spacing: settingsOrSpacing }
      : normalizeBrushSettings(settingsOrSpacing);
    this.grid = grid;
    this.tool = tool;
    this.settings = settings;
    this.spacing = settings.spacing;
    this.spacingMode = settings.spacingMode;
    this.anchorSpacing = brushAnchorSpacing(settings);
    this.footprintRadius = settings.shape === "point" ? 0 : (settings.size - 1) / 2;
    this.footprintShape = settings.shape;
    this.relevanceRadius = tool === "place" ? 0 : this.footprintRadius;
    this.planeRelevanceRadius = tool !== "place" && settings.dimension === "volume"
      ? this.footprintRadius
      : 0;
  }

  get last(): Cell | null {
    return this.lastCell ? [...this.lastCell] as Cell : null;
  }

  reset(): void {
    this.lastCell = null;
    this.planeValue = null;
    this.lastSpacingAnchor = null;
    this.emitted.clear();
  }

  private emit(anchor: Cell, anchors: Cell[]): void {
    const key = uniqueCellKey(anchor);
    if (this.emitted.has(key)) return;
    this.emitted.add(key);
    anchors.push(anchor);
  }

  private accept(anchor: Cell, anchors: Cell[], force = false): void {
    const axes = brushPlaneAxes(this.planeAxis);
    if (!force && this.lastSpacingAnchor) {
      const firstDistance = Math.abs(anchor[axes[0]] - this.lastSpacingAnchor[axes[0]]);
      const secondDistance = Math.abs(anchor[axes[1]] - this.lastSpacingAnchor[axes[1]]);
      if (this.spacingMode === "center") {
        if (Math.max(firstDistance, secondDistance) < this.spacing) return;
      } else if (this.footprintShape === "circle") {
        // A sphere projects to the same discrete disk as a planar circle.
        if (diskFootprintsTooClose(
          firstDistance,
          secondDistance,
          this.footprintRadius,
          this.spacing,
        )) return;
      } else if (Math.max(firstDistance, secondDistance) < this.anchorSpacing) {
        return;
      }
    }
    // Advance the spacing phase even when a reversal reaches an anchor already
    // emitted earlier in the gesture. Otherwise the next turn can overlap it.
    this.lastSpacingAnchor = [...anchor];
    this.emit(anchor, anchors);
  }

  private anchorRelevant(anchor: Cell): boolean {
    return this.tool === "place"
      ? withinGrid(anchor, this.grid)
      : brushFootprintIntersectsGrid(anchor, this.planeAxis, this.settings, this.grid);
  }

  private consider(anchor: Cell, anchors: Cell[]): void {
    if (!this.anchorRelevant(anchor)) {
      this.lastSpacingAnchor = null;
      return;
    }
    this.accept(anchor, anchors, this.lastSpacingAnchor === null);
  }

  private sampleBoundedSegment(from: Cell, target: Cell): Cell[] {
    const segment = boundedSupercoverLineAnchors(
      from,
      target,
      this.planeAxis,
      this.relevanceRadius,
      this.planeRelevanceRadius,
      this.grid,
    );
    const anchors: Cell[] = [];
    if (!segment) {
      this.lastSpacingAnchor = null;
      return anchors;
    }

    let index = 0;
    if (segment.skippedBefore) {
      // External distance has no useful spacing. The first actual footprint in
      // the clipped interval starts a fresh local phase.
      this.lastSpacingAnchor = null;
    } else if (segment.cells.length > 0) {
      // The old pointer cell is the first member of an uninterrupted path and
      // represents no newly travelled distance.
      index = 1;
    }

    for (; index < segment.cells.length; index += 1) {
      this.consider(segment.cells[index], anchors);
    }
    if (segment.skippedAfter) this.lastSpacingAnchor = null;
    return anchors;
  }

  push(cell: Cell): Cell[] {
    if (this.lastCell === null || this.planeValue === null) {
      this.planeValue = cell[this.planeAxis];
      this.lastCell = copyOnPlane(cell, this.planeAxis, this.planeValue);
      const first = [...this.lastCell] as Cell;
      this.emitted.add(uniqueCellKey(first));
      this.lastSpacingAnchor = this.anchorRelevant(first) ? [...first] : null;
      return [first];
    }

    const target = copyOnPlane(cell, this.planeAxis, this.planeValue);
    const axes = brushPlaneAxes(this.planeAxis);
    const firstCells = Math.abs(target[axes[0]] - this.lastCell[axes[0]]);
    const secondCells = Math.abs(target[axes[1]] - this.lastCell[axes[1]]);
    // A supercover normally advances each axis once and adds at most one extra
    // side cell per simultaneous corner crossing. This O(1) upper bound avoids
    // constructing the path merely to learn that it is too large.
    const pathCellUpperBound = 1 + firstCells + secondCells + Math.min(firstCells, secondCells);
    if (
      pathCellUpperBound > BRUSH_DIRECT_SEGMENT_THRESHOLD
      || !relevantStrokeCell(
        this.lastCell,
        this.planeAxis,
        this.relevanceRadius,
        this.planeRelevanceRadius,
        this.grid,
      )
      || !relevantStrokeCell(
        target,
        this.planeAxis,
        this.relevanceRadius,
        this.planeRelevanceRadius,
        this.grid,
      )
    ) {
      const anchors = this.sampleBoundedSegment(this.lastCell, target);
      this.lastCell = target;
      return anchors;
    }
    const path = supercoverLineAnchors(this.lastCell, target, this.planeAxis);
    const anchors: Cell[] = [];
    for (let index = 1; index < path.length; index += 1) {
      this.consider(path[index], anchors);
    }
    this.lastCell = target;
    return anchors;
  }
}

// 中文：对完整指针路径做插值与间距采样。
/** Interpolate and spacing-sample a complete list of pointer cells. */
export function sampleBrushAnchors(
  path: readonly Cell[],
  planeAxis: PlaneAxis,
  settingsOrSpacing: BrushSettings | number,
  grid: MapGrid,
  tool: BrushTool = "paint",
): Cell[] {
  const sampler = new BrushStrokeSampler(planeAxis, settingsOrSpacing, grid, tool);
  const anchors: Cell[] = [];
  for (const cell of path) anchors.push(...sampler.push(cell));
  return anchors;
}
