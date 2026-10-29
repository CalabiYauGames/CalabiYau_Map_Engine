// 中文：把区域操作应用到裁剪后的地图范围，并支持分批执行。
import { placedTransform, type NewActor } from "./actors";
import {
  boxSize,
  boxVolume,
  clipBox,
  onBoxShell,
  type Cell,
  type CellBox,
} from "./cells";
import {
  EditJobRunner,
  type EditJobChunk,
  type EditJobResult,
} from "./editJob";
import type { EditorModel, FillMode, PlacementRequest } from "./model";
import { AIR_WALL_MAX_SPAN, airWallSpanTooLarge, planAirWall, type AirWallFaces, type AirWallOptimization } from "./airWall";

// 中文：选区更新方式。
export type SelectionMode = "replace" | "add" | "toggle";

// 中文：区域操作请求（填充/擦除/上色/选择）。
export type RegionActionRequest =
  | { action: "fill"; placement: Omit<PlacementRequest, "cell">; mode: FillMode }
  | { action: "air-wall"; placement: Omit<PlacementRequest, "cell">; optimization?: AirWallOptimization; faces?: AirWallFaces }
  | { action: "erase" }
  | { action: "paint"; color: [number, number, number] }
  | { action: "select"; mode: SelectionMode };

// 中文：分批任务的可注入选项。
export interface RegionActionJobOptions {
  /** Injected by tests and callers that tune scheduling for the current device. */
  runner?: EditJobRunner;
  signal?: AbortSignal;
  /** Usually `() => editorStore.mutate(() => undefined)`. */
  publish?(chunk: EditJobChunk): void | Promise<void>;
  label?: string;
}

const defaultRegionJobRunner = new EditJobRunner();

function cellAtLinearIndex(
  box: CellBox,
  sizeY: number,
  sizeZ: number,
  index: number,
): Cell {
  const yz = sizeY * sizeZ;
  const x = Math.floor(index / yz);
  const remainder = index - x * yz;
  const y = Math.floor(remainder / sizeZ);
  const z = remainder - y * sizeZ;
  return [box.min[0] + x, box.min[1] + y, box.min[2] + z];
}

function regionActionLabel(request: RegionActionRequest): string {
  if (request.action === "fill") return "Region fill";
  if (request.action === "air-wall") return "放置空气墙（玻璃）";
  if (request.action === "erase") return "Region erase";
  if (request.action === "paint") return "Region paint";
  return "Region select";
}

// 中文：同步应用区域操作，先裁剪到可建造范围。
/** Apply one editor verb to the part of a region inside the buildable map. */
export function applyRegionAction(
  model: EditorModel,
  region: CellBox,
  request: RegionActionRequest,
): boolean {
  const box = clipBox(region, model.bounds);
  if (!box) return false;

  if (request.action === "fill") {
    model.fill(box, request.placement, request.mode);
    return true;
  }
  if (request.action === "air-wall") {
    if (airWallSpanTooLarge(box)) throw new RangeError(`空气墙选区单轴长度不能超过 ${AIR_WALL_MAX_SPAN} 格。`);
    model.placeAll(planAirWall(box, {
      itemId: request.placement.itemId,
      color: request.placement.color,
      params: request.placement.params ?? [],
    }, request.optimization, request.faces), "放置空气墙（玻璃）");
    return true;
  }

  const ids = model.idsInRegion(box);
  if (request.action === "erase") model.erase(ids);
  else if (request.action === "paint") model.paint(ids, request.color);
  else model.select(ids, request.mode);
  return true;
}

// 中文：分批应用区域操作，并保持单个撤销组。
/**
 * Apply a clipped region lazily, publishing bounded chunks while retaining one
 * model undo group. Returns `null` when the region misses the buildable map.
 *
 * Fill walks x/y/z cells lazily. Actor actions use the model's hybrid region
 * cursor, which walks cells for a small box and indexed actors for a sparse
 * large box. The publish callback owns the store's delta bridge; this function
 * never drains model deltas directly.
 */
export async function runRegionActionJob(
  model: EditorModel,
  region: CellBox,
  request: RegionActionRequest,
  options: RegionActionJobOptions = {},
): Promise<EditJobResult | null> {
  const box = clipBox(region, model.bounds);
  if (!box) return null;

  const [, sizeY, sizeZ] = boxSize(box);
  const totalUnits = boxVolume(box);
  const runner = options.runner ?? defaultRegionJobRunner;
  const label = options.label ?? regionActionLabel(request);

  if (request.action === "air-wall") {
    if (airWallSpanTooLarge(box)) throw new RangeError(`空气墙选区单轴长度不能超过 ${AIR_WALL_MAX_SPAN} 格。`);
    const actors = planAirWall(box, {
      itemId: request.placement.itemId,
      color: request.placement.color,
      params: request.placement.params ?? [],
    }, request.optimization, request.faces);
    return runner.run({
      model,
      label,
      totalUnits: actors.length,
      signal: options.signal,
      publish: options.publish,
      applyChunk: (start, end) => model.placeAll(actors.slice(start, end), label),
    });
  }

  if (request.action === "fill") {
    // Snapshot mutable request arrays before the first yield.
    const placement = {
      ...request.placement,
      color: request.placement.color === null ? null : [...request.placement.color] as [number, number, number],
      params: [...(request.placement.params ?? [])],
    };
    const mode = request.mode;
    return runner.run({
      model,
      label,
      totalUnits,
      signal: options.signal,
      publish: options.publish,
      applyChunk: (start, end) => {
        const actors: NewActor[] = [];
        for (let index = start; index < end; index += 1) {
          const cell = cellAtLinearIndex(box, sizeY, sizeZ, index);
          if (mode === "shell" && !onBoxShell(box, cell)) continue;
          if (mode === "gaps" && model.occupantAt(cell) !== null) continue;
          actors.push({
            itemId: placement.itemId,
            actorId: 0,
            color: placement.color === null ? null : [...placement.color],
            params: [...placement.params],
            transform: placedTransform(placement.transformMode ?? 1, cell, placement.rotationIndex),
          });
        }
        model.placeAll(actors, label);
      },
    });
  }

  const action = request.action;
  const color = action === "paint" ? [...request.color] as [number, number, number] : null;
  const selectionMode = action === "select" ? request.mode : null;
  const cursor = model.regionActorCursor(box);
  // A replace over an empty model still has one operation: clearing a stale or
  // externally restored selection. Other empty actions can finish immediately.
  const actionUnits = cursor.totalUnits === 0 && selectionMode === "replace" ? 1 : cursor.totalUnits;

  if (action === "select") {
    const selectedIds: number[] = [];
    let selectionApplied = false;
    let lastChunk: EditJobChunk | null = null;
    const applySelection = (): void => {
      model.select(selectedIds, request.mode);
      selectionApplied = true;
    };
    const result = await runner.run({
      model,
      label,
      totalUnits: actionUnits,
      signal: options.signal,
      publish: async (chunk) => {
        lastChunk = chunk;
        if (chunk.end === actionUnits) applySelection();
        await options.publish?.(chunk);
      },
      applyChunk: (start, end) => {
        const ids = cursor.take(end - start);
        for (const id of ids) selectedIds.push(id);
      },
    });
    // Cancellation commits the portion already scanned. The runner has
    // published that last scan chunk before it learns the signal is aborted,
    // so publish once more after installing the partial selection.
    if (!selectionApplied && lastChunk !== null) {
      applySelection();
      await options.publish?.(lastChunk);
    }
    return result;
  }

  return runner.run({
    model,
    label,
    totalUnits: actionUnits,
    signal: options.signal,
    publish: options.publish,
    applyChunk: (start, end) => {
      const ids = cursor.take(end - start);
      if (action === "erase") model.erase(ids);
      else model.paint(ids, color as [number, number, number]);
    },
  });
}
