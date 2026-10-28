import type { ImportedMap } from "../api/contracts";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { EditorModel } from "../editor/model";
import type { ProjectModel } from "../project/model";
import type { CameraPose } from "../scene/camera/frameBounds";
import type { CapturedView, CaptureViewOptions } from "../scene/SceneController";
import type { ModelVoxelWorkerClient } from "../tools/modelVoxel/planInWorker";

export interface MapEngineMcpAdapter {
  handle(action: string, params: unknown): unknown | Promise<unknown>;
}

export interface MapEngineApplicationState {
  model: EditorModel | null;
  project?: ProjectModel | null;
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
  historyJumpAvailable: boolean;
  dragActive: boolean;
  busyReasons: string[];
  requiresCoordinatedTraversal: boolean;
}

export interface MapEngineAdapterContext {
  getState(): MapEngineApplicationState;
  mutate(run: (model: EditorModel) => unknown): void;
  runHistory(direction: "undo" | "redo"): void;
  clearSelectionPreview(): void;
  projectCreateSceneObject?(name: string, editorActorIds: readonly number[]): string;
  projectDeleteSceneObject?(objectId: string): void;
  /** The live viewport camera, once the 3D scene exists. */
  cameraPose?(): CameraPose;
  /** Put the viewport camera at a pose and refit its clip planes. */
  placeCamera?(position: [number, number, number], target: [number, number, number]): CameraPose;
  /** Draw one frame and return image metadata plus the byte count. */
  captureView?(options: CaptureViewOptions): CapturedView;
  /**
   * Supply the model solver directly instead of spawning a worker.
   *
   * The model importer is the only part of this layer that needs a Worker, and
   * a host without one — a test, or a build that runs the solve on the main
   * thread — can answer with an object that implements the same three methods.
   */
  modelSolver?(): ModelVoxelWorkerClient;
}
