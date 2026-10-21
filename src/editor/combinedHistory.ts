// 中文：把编辑器命令与项目级命令合并成单一时间线，供撤销/重做展示。
import type { EditorHistoryTimelineEntry } from "./model";
import type { HistoryStateToken } from "./packedHistory";

// 中文：一条项目级命令跨越的编辑器状态范围。
export interface CombinedHistoryCheckpoint {
  readonly label: string;
  readonly editorStateBefore: HistoryStateToken;
  readonly editorStateAfter: HistoryStateToken;
  readonly projectionCoverage?: boolean;
}

// 中文：合并后的时间线与游标。
export interface CombinedHistoryView {
  readonly timeline: readonly EditorHistoryTimelineEntry[];
  readonly cursor: number;
  readonly requiresCoordinatedTraversal: boolean;
}

interface ResolvedCheckpoint {
  readonly checkpoint: CombinedHistoryCheckpoint;
  readonly start: number;
  readonly end: number;
  readonly applied: boolean;
}

interface VisibleOperation {
  readonly entry: Omit<EditorHistoryTimelineEntry, "cursor">;
  readonly applied: boolean;
}

function projectEntry(
  checkpoint: CombinedHistoryCheckpoint,
  covered: readonly EditorHistoryTimelineEntry[],
): Omit<EditorHistoryTimelineEntry, "cursor"> {
  return {
    kind: "project",
    label: checkpoint.label,
    byteSize: covered.reduce((bytes, entry) => bytes + entry.byteSize, 0),
    actorChangeCount: covered.reduce((count, entry) => count + entry.actorChangeCount, 0),
    selectionChanged: covered.some((entry) => entry.selectionChanged),
    linksChanged: covered.some((entry) => entry.linksChanged),
  };
}

// 中文：按时间顺序合并两类历史，复合命令折叠为一行。
/**
 * Present Editor and Project commands as one chronological branch.
 *
 * Project-only commands share one Editor state on both sides, while composite
 * commands span the Editor states they own. Projection coverage is deliberately
 * omitted because the corresponding Editor command is already visible.
 */
export function combineHistoryTimeline(
  editorTimeline: readonly EditorHistoryTimelineEntry[],
  editorCursor: number,
  undoCheckpoints: readonly CombinedHistoryCheckpoint[],
  redoCheckpoints: readonly CombinedHistoryCheckpoint[],
  cursorForState: (state: HistoryStateToken) => number | null,
): CombinedHistoryView {
  const origin = editorTimeline.find((entry) => entry.cursor === 0);
  if (!origin) {
    return {
      timeline: editorTimeline,
      cursor: editorCursor,
      requiresCoordinatedTraversal: false,
    };
  }

  const editorCommands = editorTimeline
    .filter((entry) => entry.cursor > 0)
    .slice()
    .sort((a, b) => a.cursor - b.cursor);
  const commandByCursor = new Map(editorCommands.map((entry) => [entry.cursor, entry]));
  const commandCount = editorCommands.length;
  const chronological = [
    ...undoCheckpoints.map((checkpoint) => ({ checkpoint, applied: true, direction: "undo" as const })),
    ...redoCheckpoints.slice().reverse().map((checkpoint) => ({
      checkpoint,
      applied: false,
      direction: "redo" as const,
    })),
  ];
  const byStart = new Map<number, ResolvedCheckpoint[]>();
  let requiresCoordinatedTraversal = false;

  for (const candidate of chronological) {
    const start = cursorForState(candidate.checkpoint.editorStateBefore);
    const end = cursorForState(candidate.checkpoint.editorStateAfter);
    if (candidate.checkpoint.projectionCoverage) {
      if (start !== null && end !== null) requiresCoordinatedTraversal = true;
      continue;
    }
    if (end === null || end > commandCount) continue;

    // A composite command can outlive its earliest Editor checkpoint after
    // history-budget eviction. Keep it as one visible barrier and consume the
    // retained tail it still owns instead of exposing internal Editor steps.
    const resolvedStart = start === null && candidate.direction === "undo" ? 0 : start;
    if (resolvedStart === null || resolvedStart > end) continue;
    requiresCoordinatedTraversal = true;
    const resolved: ResolvedCheckpoint = { ...candidate, start: resolvedStart, end };
    const bucket = byStart.get(resolvedStart);
    if (bucket) bucket.push(resolved);
    else byStart.set(resolvedStart, [resolved]);
  }

  const operations: VisibleOperation[] = [];
  let stateCursor = 0;
  while (stateCursor <= commandCount) {
    let advancedByProject = false;
    for (const resolved of byStart.get(stateCursor) ?? []) {
      const covered = editorCommands.filter((entry) => (
        entry.cursor > resolved.start && entry.cursor <= resolved.end
      ));
      operations.push({
        entry: projectEntry(resolved.checkpoint, covered),
        applied: resolved.applied,
      });
      if (resolved.end > stateCursor) {
        stateCursor = resolved.end;
        advancedByProject = true;
        break;
      }
    }
    if (advancedByProject) continue;
    if (stateCursor === commandCount) break;

    const editorEntry = commandByCursor.get(stateCursor + 1);
    stateCursor += 1;
    if (!editorEntry) continue;
    operations.push({
      entry: {
        kind: editorEntry.kind,
        label: editorEntry.label,
        byteSize: editorEntry.byteSize,
        actorChangeCount: editorEntry.actorChangeCount,
        selectionChanged: editorEntry.selectionChanged,
        linksChanged: editorEntry.linksChanged,
      },
      applied: editorEntry.cursor <= editorCursor,
    });
  }

  return {
    timeline: [
      { ...origin, cursor: 0 },
      ...operations.map(({ entry }, index) => ({ ...entry, cursor: index + 1 })),
    ],
    cursor: operations.filter((operation) => operation.applied).length,
    requiresCoordinatedTraversal,
  };
}
