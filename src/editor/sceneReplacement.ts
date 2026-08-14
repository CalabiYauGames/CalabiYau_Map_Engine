import type { EditDrag } from "./drag";

interface ReplacementModel {
  readonly contentRevision: string;
}

/** Editor-owned state whose replacement could discard work. */
export interface SceneReplacementState {
  model: ReplacementModel | null;
  drag: EditDrag | null;
  generatedRevision: number;
}

/** The exact state the user agreed could be replaced. */
export interface SceneReplacementCheckpoint {
  model: ReplacementModel | null;
  contentRevision: string | null;
  generatedRevision: number;
}

/** Capture a replaceable session only between gestures. */
export function captureSceneReplacement(state: SceneReplacementState): SceneReplacementCheckpoint | null {
  if (state.drag !== null) return null;
  return {
    model: state.model,
    contentRevision: state.model?.contentRevision ?? null,
    generatedRevision: state.generatedRevision,
  };
}

/** Whether replacing the scene would still discard only the state that was approved. */
export function sceneReplacementCurrent(
  checkpoint: SceneReplacementCheckpoint,
  state: SceneReplacementState,
): boolean {
  return state.drag === null
    && state.model === checkpoint.model
    && (state.model?.contentRevision ?? null) === checkpoint.contentRevision
    && state.generatedRevision === checkpoint.generatedRevision;
}
