// 中文：场景替换前的内容快照，防止丢弃用户未保存的编辑。
import type { EditDrag } from "./drag";

interface ReplacementModel {
  readonly contentRevision: string;
}

// 中文：可能被替换掉的编辑器状态。
/** Editor-owned state whose replacement could discard work. */
export interface SceneReplacementState {
  model: ReplacementModel | null;
  drag: EditDrag | null;
  generatedRevision: number;
}

// 中文：用户已确认可替换的状态快照。
/** The exact state the user agreed could be replaced. */
export interface SceneReplacementCheckpoint {
  model: ReplacementModel | null;
  contentRevision: string | null;
  generatedRevision: number;
}

// 中文：仅在无手势进行时捕获快照。
/** Capture a replaceable session only between gestures. */
export function captureSceneReplacement(state: SceneReplacementState): SceneReplacementCheckpoint | null {
  if (state.drag !== null) return null;
  return {
    model: state.model,
    contentRevision: state.model?.contentRevision ?? null,
    generatedRevision: state.generatedRevision,
  };
}

// 中文：判断当前状态是否仍与确认时一致。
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
