import { clipBox, type CellBox } from "./cells";
import type { EditorModel, FillMode, PlacementRequest } from "./model";

type SelectionMode = "replace" | "add" | "toggle";

export type RegionActionRequest =
  | { action: "fill"; placement: Omit<PlacementRequest, "cell">; mode: FillMode }
  | { action: "erase" }
  | { action: "paint"; color: [number, number, number] }
  | { action: "select"; mode: SelectionMode };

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

  const ids = model.idsInRegion(box);
  if (request.action === "erase") model.erase(ids);
  else if (request.action === "paint") model.paint(ids, request.color);
  else model.select(ids, request.mode);
  return true;
}
