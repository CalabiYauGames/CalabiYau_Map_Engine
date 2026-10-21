import type { EditorTransform } from "../editor/actors";
import type { Cell } from "../editor/cells";
import type { Vector3 } from "../editor/transform";
import { modelBlockCapability } from "./modelVoxel/blockCapabilities";

// 中文：地图优化工具——重叠方块去重，以及模型空腔/外壳的删减逻辑。

const HIDDEN_SETTINGS_ITEM_ID = 999;
const MAX_ITEM_ID = 0xffff;

const FACE_NEIGHBOURS: readonly Cell[] = [
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
];

// 中文：优化作用域中的演员：id、物品与变换。
export interface OptimizationScopeActor {
  readonly id: number;
  readonly itemId: number;
  readonly transform: EditorTransform;
}

interface OverlapGroupBase {
  readonly key: string;
  readonly actors: OptimizationScopeActor[];
}

// 中文：重叠组：同一位置/单元格上堆叠的多个演员。
export type OverlapGroup =
  | (OverlapGroupBase & {
    readonly mode: 1;
    readonly cell: Cell;
    readonly position?: never;
  })
  | (OverlapGroupBase & {
    readonly mode: 2 | 3;
    readonly position: Vector3;
    readonly cell?: never;
  });

// 中文：按 ItemID 过滤：仅保留或排除列表中的物品。
export interface ItemIdFilter {
  readonly mode: "only" | "exclude";
  readonly itemIds: readonly number[];
}

/** Parse the comma, semicolon or whitespace separated ItemID list used by the dialog. */
// 中文：解析对话框中逗号/分号/空白分隔的 ItemID 列表，去重并排序。
export function parseItemIdList(text: string): number[] {
  const result = new Set<number>();
  for (const token of text.trim().split(/[\s,;|\uFF0C\uFF1B]+/)) {
    if (!/^\d+$/.test(token)) continue;
    const value = Number(token);
    if (Number.isSafeInteger(value) && value >= 0 && value <= MAX_ITEM_ID) result.add(value);
  }
  return [...result].sort((a, b) => a - b);
}

function finiteVector(vector: readonly number[]): boolean {
  return vector.length === 3 && vector.every(Number.isFinite);
}

function numberKey(value: number): string {
  return Object.is(value, -0) ? "0" : String(value);
}

function vectorKey(vector: readonly number[]): string {
  return vector.map(numberKey).join("|");
}

/**
 * Compact blocks are cubes, so their quarter-turn does not change overlap.
 * Free transforms deliberately use their authored values rather than a rounded
 * cell: grouping a nearby actor here would make optimization destructive.
 */
// 中文：重叠判定键：整格用 cell，自由变换用位置/缩放/旋转的原值。
function overlapKey(transform: EditorTransform): string | null {
  if (transform.mode === 1) {
    return finiteVector(transform.cell) ? `1|${vectorKey(transform.cell)}` : null;
  }
  if (!finiteVector(transform.location) || !finiteVector(transform.scale)) return null;
  if (transform.mode === 3) return `3|${vectorKey(transform.location)}|${vectorKey(transform.scale)}`;
  if (!finiteVector(transform.rotation)) return null;
  return `2|${vectorKey(transform.location)}|${vectorKey(transform.scale)}|${vectorKey(transform.rotation)}`;
}

function compareNumber(a: number, b: number): number {
  if (Object.is(a, b) || a === b) return 0;
  if (Number.isNaN(a)) return 1;
  if (Number.isNaN(b)) return -1;
  return a < b ? -1 : 1;
}

function compareVector(a: readonly number[], b: readonly number[]): number {
  for (let axis = 0; axis < 3; axis += 1) {
    const compared = compareNumber(a[axis], b[axis]);
    if (compared !== 0) return compared;
  }
  return 0;
}

function compareActors(a: OptimizationScopeActor, b: OptimizationScopeActor): number {
  const id = compareNumber(a.id, b.id);
  if (id !== 0) return id;
  const itemId = compareNumber(a.itemId, b.itemId);
  if (itemId !== 0) return itemId;
  const aKey = overlapKey(a.transform) ?? "";
  const bKey = overlapKey(b.transform) ?? "";
  return aKey < bKey ? -1 : aKey > bKey ? 1 : 0;
}

function compareGroups(a: OverlapGroup, b: OverlapGroup): number {
  const mode = a.mode - b.mode;
  if (mode !== 0) return mode;
  const position = compareVector(
    a.mode === 1 ? a.cell : a.position,
    b.mode === 1 ? b.cell : b.position,
  );
  if (position !== 0) return position;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

// 中文：按变换完全一致分组，返回至少两个成员的重叠组。
export function findOverlapGroups(
  actors: readonly OptimizationScopeActor[],
  filter: ItemIdFilter,
): OverlapGroup[] {
  const itemIds = new Set(filter.itemIds);
  const groups = new Map<string, OptimizationScopeActor[]>();

  for (const actor of actors) {
    if (actor.itemId === HIDDEN_SETTINGS_ITEM_ID) continue;
    const listed = itemIds.has(actor.itemId);
    if ((filter.mode === "only" && !listed) || (filter.mode === "exclude" && listed)) continue;
    const key = overlapKey(actor.transform);
    if (key === null) continue;
    const group = groups.get(key);
    if (group) group.push(actor);
    else groups.set(key, [actor]);
  }

  const result: OverlapGroup[] = [];
  for (const [key, members] of groups) {
    if (members.length < 2) continue;
    members.sort(compareActors);
    const transform = members[0].transform;
    if (transform.mode === 1) {
      result.push({ key, mode: 1, cell: [...transform.cell], actors: members });
    } else {
      result.push({ key, mode: transform.mode, position: [...transform.location], actors: members });
    }
  }
  return result.sort(compareGroups);
}

/**
 * Choose the actors removed from already-detected overlap groups.
 *
 * A linked actor is a mandatory keeper. Once a group has one, every ordinary
 * member is redundant and may still be removed; a stale manual keeper choice
 * must not override that protection. Groups without protected members keep the
 * requested member when it still belongs to the group, or their first stable
 * member otherwise.
 */
// 中文：计算重叠组中应删除的演员；被引用的演员强制保留。
export function findOverlapRemovalIds(
  groups: readonly OverlapGroup[],
  keepByGroup: ReadonlyMap<string, number> = new Map<string, number>(),
  protectedIds: ReadonlySet<number> = new Set<number>(),
): number[] {
  const removed = new Set<number>();
  for (const group of groups) {
    if (group.actors.some((actor) => protectedIds.has(actor.id))) {
      for (const actor of group.actors) {
        if (!protectedIds.has(actor.id)) removed.add(actor.id);
      }
      continue;
    }
    const requested = keepByGroup.get(group.key);
    const keeper = requested !== undefined && group.actors.some((actor) => actor.id === requested)
      ? requested
      : group.actors[0]?.id;
    for (const actor of group.actors) {
      if (actor.id !== keeper) removed.add(actor.id);
    }
  }
  return sortedIds(removed);
}

interface OccupiedCell {
  readonly cell: Cell;
  readonly actors: OptimizationScopeActor[];
}

function modelCellKey(cell: readonly number[]): string {
  return `${cell[0]},${cell[1]},${cell[2]}`;
}

function validModelCell(cell: readonly number[]): cell is Cell {
  return cell.length === 3 && cell.every((value) => (
    Number.isSafeInteger(value)
    && value > Number.MIN_SAFE_INTEGER
    && value < Number.MAX_SAFE_INTEGER
  ));
}

/** Only measured fixed cubes are safe to interpret as one occupied grid cell. */
// 中文：只有实测固定大小的立方体才能当作一个占用的整格。
export function isModelOptimizationActor(actor: OptimizationScopeActor): boolean {
  if (actor.itemId === HIDDEN_SETTINGS_ITEM_ID || actor.transform.mode !== 1) return false;
  const capability = modelBlockCapability(actor.itemId);
  return capability?.primitiveKind === "cube"
    && capability.transformMode === 1
    && capability.scaleKind === "fixed"
    && validModelCell(actor.transform.cell);
}

function collectOccupiedCells(actors: readonly OptimizationScopeActor[]): Map<string, OccupiedCell> {
  const occupied = new Map<string, OccupiedCell>();
  for (const actor of actors) {
    if (!isModelOptimizationActor(actor) || actor.transform.mode !== 1) continue;
    const key = modelCellKey(actor.transform.cell);
    const entry = occupied.get(key);
    if (entry) entry.actors.push(actor);
    else occupied.set(key, { cell: [...actor.transform.cell], actors: [actor] });
  }
  return occupied;
}

function neighbour(cell: Cell, delta: Cell): Cell {
  return [cell[0] + delta[0], cell[1] + delta[1], cell[2] + delta[2]];
}

function sortedIds(ids: Set<number>): number[] {
  return [...ids].sort(compareNumber);
}

// 中文：完全被六个面邻居包围的内部方块，可以直接删除。
function hollowRemovalIds(occupied: ReadonlyMap<string, OccupiedCell>): number[] {
  const removed = new Set<number>();
  for (const entry of occupied.values()) {
    const internal = FACE_NEIGHBOURS.every((delta) => occupied.has(modelCellKey(neighbour(entry.cell, delta))));
    if (internal) entry.actors.forEach((actor) => removed.add(actor.id));
  }
  return sortedIds(removed);
}

type Axis = 0 | 1 | 2;

interface AirRun {
  readonly key: string;
  readonly u: number;
  readonly v: number;
  readonly start: number;
  readonly end: number;
}

/**
 * Lazily flood empty cells as maximal runs along the model's longest axis.
 * A million-cell gap is one run, while an enclosed cavity costs its projected
 * surface area rather than its volume.
 */
// 中文：沿最长轴把空气洪泛成连续段，判断空格是否连通到边界。
class ExteriorAir {
  private readonly runAxis: Axis;
  private readonly crossAxes: readonly [Axis, Axis];
  private readonly min: Cell;
  private readonly max: Cell;
  private readonly occupiedByRow = new Map<string, number[]>();
  private readonly rows = new Map<string, AirRun[]>();
  private readonly external = new Map<string, boolean>();

  constructor(cells: readonly OccupiedCell[]) {
    const cellMin: Cell = [...cells[0].cell];
    const cellMax: Cell = [...cells[0].cell];
    for (const { cell } of cells) {
      for (let axis = 0; axis < 3; axis += 1) {
        cellMin[axis] = Math.min(cellMin[axis], cell[axis]);
        cellMax[axis] = Math.max(cellMax[axis], cell[axis]);
      }
    }
    this.min = [cellMin[0] - 1, cellMin[1] - 1, cellMin[2] - 1];
    this.max = [cellMax[0] + 1, cellMax[1] + 1, cellMax[2] + 1];

    const spans = this.max.map((value, axis) => value - this.min[axis]);
    this.runAxis = (spans[1] > spans[0] && spans[1] >= spans[2]
      ? 1
      : spans[2] > spans[0] && spans[2] > spans[1]
        ? 2
        : 0) as Axis;
    this.crossAxes = [0, 1, 2].filter((axis) => axis !== this.runAxis) as [Axis, Axis];

    for (const { cell } of cells) {
      const rowKey = this.rowKey(cell[this.crossAxes[0]], cell[this.crossAxes[1]]);
      const positions = this.occupiedByRow.get(rowKey);
      if (positions) positions.push(cell[this.runAxis]);
      else this.occupiedByRow.set(rowKey, [cell[this.runAxis]]);
    }
    for (const positions of this.occupiedByRow.values()) positions.sort((a, b) => a - b);
  }

  isExternal(cell: Cell): boolean {
    const u = cell[this.crossAxes[0]];
    const v = cell[this.crossAxes[1]];
    const start = this.runAt(u, v, cell[this.runAxis]);
    if (start === null) return true;
    const known = this.external.get(start.key);
    if (known !== undefined) return known;

    const discovered = new Map<string, AirRun>([[start.key, start]]);
    const pending = [start];
    let result = false;

    while (pending.length > 0) {
      const run = pending.pop()!;
      const cached = this.external.get(run.key);
      if (cached !== undefined) {
        result = cached;
        break;
      }
      if (this.touchesBoundary(run)) {
        result = true;
        break;
      }

      for (const [du, dv] of [[-1, 0], [1, 0], [0, -1], [0, 1]] as const) {
        const nextU = run.u + du;
        const nextV = run.v + dv;
        if (nextU < this.min[this.crossAxes[0]] || nextU > this.max[this.crossAxes[0]]) continue;
        if (nextV < this.min[this.crossAxes[1]] || nextV > this.max[this.crossAxes[1]]) continue;
        for (const adjacent of this.overlappingRuns(nextU, nextV, run.start, run.end)) {
          if (discovered.has(adjacent.key)) continue;
          discovered.set(adjacent.key, adjacent);
          pending.push(adjacent);
        }
      }
    }

    for (const run of discovered.values()) this.external.set(run.key, result);
    return result;
  }

  private rowKey(u: number, v: number): string {
    return `${u},${v}`;
  }

  private runsAt(u: number, v: number): AirRun[] {
    const rowKey = this.rowKey(u, v);
    const cached = this.rows.get(rowKey);
    if (cached) return cached;

    const runs: AirRun[] = [];
    const positions = this.occupiedByRow.get(rowKey) ?? [];
    let cursor = this.min[this.runAxis];
    for (const position of positions) {
      if (cursor < position) runs.push(this.airRun(u, v, cursor, position - 1));
      cursor = position + 1;
    }
    if (cursor <= this.max[this.runAxis]) runs.push(this.airRun(u, v, cursor, this.max[this.runAxis]));
    this.rows.set(rowKey, runs);
    return runs;
  }

  private airRun(u: number, v: number, start: number, end: number): AirRun {
    return { key: `${u},${v}|${start}`, u, v, start, end };
  }

  private runAt(u: number, v: number, position: number): AirRun | null {
    const runs = this.runsAt(u, v);
    let low = 0;
    let high = runs.length - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const run = runs[middle];
      if (position < run.start) high = middle - 1;
      else if (position > run.end) low = middle + 1;
      else return run;
    }
    return null;
  }

  private overlappingRuns(u: number, v: number, start: number, end: number): AirRun[] {
    const runs = this.runsAt(u, v);
    let low = 0;
    let high = runs.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (runs[middle].end < start) low = middle + 1;
      else high = middle;
    }
    const result: AirRun[] = [];
    for (let index = low; index < runs.length && runs[index].start <= end; index += 1) result.push(runs[index]);
    return result;
  }

  private touchesBoundary(run: AirRun): boolean {
    return run.start === this.min[this.runAxis]
      || run.end === this.max[this.runAxis]
      || run.u === this.min[this.crossAxes[0]]
      || run.u === this.max[this.crossAxes[0]]
      || run.v === this.min[this.crossAxes[1]]
      || run.v === this.max[this.crossAxes[1]];
  }
}

// 中文：剔除不接触外部空气的方块，只留下外壳。
function shellRemovalIds(occupied: ReadonlyMap<string, OccupiedCell>): number[] {
  const cells = [...occupied.values()];
  if (cells.length === 0) return [];
  const air = new ExteriorAir(cells);
  const removed = new Set<number>();

  for (const entry of cells) {
    const touchesExterior = FACE_NEIGHBOURS.some((delta) => {
      const next = neighbour(entry.cell, delta);
      return !occupied.has(modelCellKey(next)) && air.isExternal(next);
    });
    if (!touchesExterior) entry.actors.forEach((actor) => removed.add(actor.id));
  }
  return sortedIds(removed);
}

// 中文：模型优化的入口：按 hollow（空腔）或 shell（外壳）返回待删 id。
export function findModelOptimizationRemovalIds(
  actors: readonly OptimizationScopeActor[],
  mode: "hollow" | "shell",
): number[] {
  const occupied = collectOccupiedCells(actors);
  return mode === "hollow" ? hollowRemovalIds(occupied) : shellRemovalIds(occupied);
}
