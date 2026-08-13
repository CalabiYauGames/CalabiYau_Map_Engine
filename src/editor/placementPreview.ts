import type { ItemParamTable } from "../data/compileInWorker";
import type { PendingPair } from "../state/editorStore";
import type { Cell } from "./cells";
import type { EditorActor } from "./actors";

function previewActor(
  id: number,
  itemId: number,
  cell: Cell,
  rotationIndex: number,
  color: readonly [number, number, number] | null,
  itemParams: ItemParamTable | null | undefined,
): EditorActor {
  return {
    id,
    itemId,
    actorId: 0,
    color: color === null ? null : [...color],
    params: [...(itemParams?.[itemId] ?? [])],
    transform: { mode: 1, cell: [...cell], rotationIndex },
  };
}

/** Actors drawn while the place tool is aimed at a cell. */
export function placementPreviewActors(
  cell: Cell | null,
  itemId: number,
  rotationIndex: number,
  color: readonly [number, number, number],
  pendingPair: PendingPair | null,
  itemParams: ItemParamTable | null | undefined,
): EditorActor[] {
  if (!pendingPair) {
    return cell === null ? [] : [previewActor(-1, itemId, cell, rotationIndex, color, itemParams)];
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
  )];
  if (cell !== null) {
    actors.push(previewActor(
      -2,
      pendingPair.partnerItemId,
      cell,
      rotationIndex,
      pendingPair.color,
      itemParams,
    ));
  }
  return actors;
}
