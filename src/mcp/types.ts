import type { ImportedMap } from "../api/contracts";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { EditorModel } from "../editor/model";

export interface MapEngineMcpAdapter {
  handle(action: string, params: unknown): unknown | Promise<unknown>;
}

export interface MapEngineApplicationState {
  model: EditorModel | null;
  currentMap: Pick<ImportedMap, "id" | "name" | "sceneKey"> | null;
  itemCatalog: ItemLookup | null;
  projectRevision: number;
  phase: string;
  editing: boolean;
  tool: string;
  busy: boolean;
  readOnly: boolean;
  readOnlyReason: string | null;
  preview: boolean;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
}

export interface MapEngineAdapterContext {
  getState(): MapEngineApplicationState;
  mutate(run: (model: EditorModel) => unknown): void;
  runHistory(direction: "undo" | "redo"): void;
  clearSelectionPreview(): void;
  enableEditMode?(): void;
}
