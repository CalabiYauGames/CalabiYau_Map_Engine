import type { ItemParamTable } from "../data/compileInWorker";
import type { PendingPair } from "../state/editorStore";
import type { PersistentTransformMode } from "./actors";
import type { PlaceBrushPolicy } from "./brush";
import type { Cell } from "./cells";
import { cellsEqual, withinGrid } from "./cells";
import type { EditorModel } from "./model";
import { placementPreviewActors } from "./placementPreview";

/**
 * Largest placement preview rebuilt as real actor geometry on every hover.
 *
 * Larger brushes and stamps still show their complete cell outline and commit
 * every requested cell; only the expensive transient actor batch is omitted.
 */
export const MAX_PLACEMENT_GHOST_ACTORS = 512;

/** Return all preview actors, or `null` when the UI should use its outline only. */
export function placementGhostActorsOrNull<T>(actors: readonly T[]): readonly T[] | null {
  return actors.length <= MAX_PLACEMENT_GHOST_ACTORS ? actors : null;
}

interface PlacementBrushPreviewOptions {
  cells: readonly Cell[];
  itemId: number;
  rotationIndex: number;
  color: readonly [number, number, number];
  pendingPair: PendingPair | null;
  /** The selected item starts a two-click pair and can preview only one cell. */
  pairConstrained?: boolean;
  policy: PlaceBrushPolicy;
  model: EditorModel;
  itemParams: ItemParamTable | null | undefined;
  transformModeFor?: (itemId: number) => PersistentTransformMode;
}

/** Match the occupancy rules `EditorModel.placePair` applies to either half. */
export function placementPairCellAvailable(
  model: EditorModel,
  cell: Cell,
  policy: PlaceBrushPolicy,
): boolean {
  const occupant = model.occupantAt(cell);
  if (occupant === null) return true;
  return policy === "replace" && model.linkFor(occupant) === null;
}

/** Build only the placement ghosts the model would actually commit. */
export function placementBrushPreviewActors({
  cells,
  itemId,
  rotationIndex,
  color,
  pendingPair,
  pairConstrained = false,
  policy,
  model,
  itemParams,
  transformModeFor = () => 1,
}: PlacementBrushPreviewOptions) {
  if (pendingPair) {
    const target = cells[0] ?? null;
    const targetValid = target !== null
      && withinGrid(target, model.bounds)
      && !cellsEqual(pendingPair.cell, target)
      && placementPairCellAvailable(model, pendingPair.cell, policy)
      && placementPairCellAvailable(model, target, policy);
    return {
      actors: placementPreviewActors(
        targetValid ? target : null,
        itemId,
        rotationIndex,
        color,
        pendingPair,
        itemParams,
        transformModeFor,
      ),
      persistentCount: 1,
      targetValid,
    };
  }

  if (pairConstrained) {
    const target = cells[0] ?? null;
    const targetValid = target !== null
      && withinGrid(target, model.bounds)
      && placementPairCellAvailable(model, target, policy);
    return {
      actors: targetValid
        ? placementPreviewActors(
          target,
          itemId,
          rotationIndex,
          color,
          null,
          itemParams,
          transformModeFor,
        )
        : [],
      persistentCount: 0,
      targetValid,
    };
  }

  // Decide before mapping cells to Actor objects. A map-scale brush may contain
  // millions of cells; constructing those transient objects only to discard the
  // ghost batch at the caller defeats the preview cap.
  if (cells.length > MAX_PLACEMENT_GHOST_ACTORS) {
    return {
      actors: [],
      persistentCount: 0,
      targetValid: true,
    };
  }

  const previewCells = policy === "gaps"
    ? cells.filter((cell) => model.occupantAt(cell) === null)
    : cells;
  return {
    actors: previewCells.flatMap((cell, index) => placementPreviewActors(
      cell,
      itemId,
      rotationIndex,
      color,
      null,
      itemParams,
      transformModeFor,
    ).map((actor) => ({ ...actor, id: -1 - index }))),
    persistentCount: 0,
    targetValid: cells.length > 0,
  };
}
