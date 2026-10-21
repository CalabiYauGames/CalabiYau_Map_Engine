// 中文：投影桥接历史项的可达性清理，避免拦截其他合法撤销/重做。
import type { HistoryStateToken } from "../editor/packedHistory";

export type ProjectionCoverageDirection = "undo" | "redo";

// 中文：单个历史步骤与投影覆盖标记的对应关系。
export interface ProjectionCoverageCheckpoint {
  readonly projectionCoverage?: boolean;
  readonly editorStateBefore: HistoryStateToken;
  readonly editorStateAfter: HistoryStateToken;
}

// 中文：按方向取得该步骤末端的编辑器状态令牌。
export function projectionCoverageTarget(
  checkpoint: ProjectionCoverageCheckpoint,
  direction: ProjectionCoverageDirection,
): HistoryStateToken {
  return direction === "undo"
    ? checkpoint.editorStateBefore
    : checkpoint.editorStateAfter;
}

// 中文：从栈顶循环剔除目标状态已不存在的投影桥接项。
/**
 * Remove projection bridge entries whose destination disappeared with an
 * evicted or abandoned Editor branch. Such an entry must not intercept a
 * different, still-valid Editor Undo/Redo command at the same source state.
 */
export function discardUnreachableProjectionCoverage<T extends ProjectionCoverageCheckpoint>(
  stack: T[],
  direction: ProjectionCoverageDirection,
  hasState: (state: HistoryStateToken) => boolean,
  isScoped: (entry: T) => boolean = () => true,
): number {
  let removed = 0;
  while (true) {
    const entry = stack.at(-1);
    if (!entry || !entry.projectionCoverage || !isScoped(entry)) return removed;
    if (hasState(projectionCoverageTarget(entry, direction))) return removed;
    stack.pop();
    removed += 1;
  }
}
