// 中文：构造放置工具瞄准单元时显示的预览 actor。
import type { ItemParamTable } from "../data/compileInWorker";
import type { PendingPair } from "../state/editorStore";
import type { Cell } from "./cells";
import { placedTransform, type EditorActor, type PersistentTransformMode } from "./actors";

function previewActor(
  id: number,
  itemId: number,
  cell: Cell,
  rotationIndex: number,
  color: readonly [number, number, number] | null,
  itemParams: ItemParamTable | null | undefined,
  transformMode: PersistentTransformMode,
): EditorActor {
  return {
    id,
    itemId,
    actorId: 0,
    color: color === null ? null : [...color],
    params: [...(itemParams?.[itemId] ?? [])],
    transform: placedTransform(transformMode, cell, rotationIndex),
  };
}

// 中文：瞄准单元或配对第二击时绘制的预览 actor。
/** Actors drawn while the place tool is aimed at a cell. */
export function placementPreviewActors(
  cell: Cell | null,
  itemId: number,
  rotationIndex: number,
  color: readonly [number, number, number],
  pendingPair: PendingPair | null,
  itemParams: ItemParamTable | null | undefined,
  transformModeFor: ((itemId: number) => PersistentTransformMode) = () => 1,
): EditorActor[] {
  if (!pendingPair) {
    return cell === null ? [] : [previewActor(-1, itemId, cell, rotationIndex, color, itemParams, transformModeFor(itemId))];
  }

  // Neither half reaches the model until the second click. Keep the already
  // aimed main visible beside the partner that still follows the pointer.
  const actors = [previewActor(
    -1,
    pendingPair.itemId,
    pendingPair.cell,
    pendingPair.rotationIndex,
    pendingPair.color,
    itemParams,
    transformModeFor(pendingPair.itemId),
  )];
  if (cell !== null) {
    actors.push(previewActor(
      -2,
      pendingPair.partnerItemId,
      cell,
      rotationIndex,
      pendingPair.color,
      itemParams,
      transformModeFor(pendingPair.partnerItemId),
    ));
  }
  return actors;
}
