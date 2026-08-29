import type { HistoryStateToken } from "../editor/packedHistory";

export type ProjectionCoverageDirection = "undo" | "redo";

export interface ProjectionCoverageCheckpoint {
  readonly projectionCoverage?: boolean;
  readonly editorStateBefore: HistoryStateToken;
  readonly editorStateAfter: HistoryStateToken;
}

export function projectionCoverageTarget(
  checkpoint: ProjectionCoverageCheckpoint,
  direction: ProjectionCoverageDirection,
): HistoryStateToken {
  return direction === "undo"
    ? checkpoint.editorStateBefore
    : checkpoint.editorStateAfter;
}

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
