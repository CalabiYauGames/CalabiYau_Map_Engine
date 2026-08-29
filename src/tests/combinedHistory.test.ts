import { describe, expect, it } from "vitest";
import { combineHistoryTimeline, type CombinedHistoryCheckpoint } from "../editor/combinedHistory";
import type { EditorHistoryTimelineEntry } from "../editor/model";
import type { HistoryStateToken } from "../editor/packedHistory";

function token(): HistoryStateToken {
  return Object.freeze({}) as HistoryStateToken;
}

function origin(): EditorHistoryTimelineEntry {
  return {
    cursor: 0,
    kind: "origin",
    label: "历史起点",
    byteSize: 0,
    actorChangeCount: 0,
    selectionChanged: false,
    linksChanged: false,
  };
}

function command(
  cursor: number,
  label: string,
  patch: Partial<EditorHistoryTimelineEntry> = {},
): EditorHistoryTimelineEntry {
  return {
    cursor,
    kind: "command",
    label,
    byteSize: 10,
    actorChangeCount: 1,
    selectionChanged: false,
    linksChanged: false,
    ...patch,
  };
}

function checkpoint(
  label: string,
  editorStateBefore: HistoryStateToken,
  editorStateAfter: HistoryStateToken,
  projectionCoverage = false,
): CombinedHistoryCheckpoint {
  return { label, editorStateBefore, editorStateAfter, projectionCoverage };
}

function cursorLookup(states: readonly HistoryStateToken[]) {
  const cursors = new Map(states.map((state, cursor) => [state, cursor]));
  return (state: HistoryStateToken): number | null => cursors.get(state) ?? null;
}

describe("combined Editor and Project history", () => {
  it("shows a Project-only command on an otherwise empty Editor branch", () => {
    const s0 = token();
    const view = combineHistoryTimeline(
      [origin()],
      0,
      [checkpoint("创建对象", s0, s0)],
      [],
      cursorLookup([s0]),
    );

    expect(view.cursor).toBe(1);
    expect(view.requiresCoordinatedTraversal).toBe(true);
    expect(view.timeline.map((entry) => [entry.cursor, entry.kind, entry.label])).toEqual([
      [0, "origin", "历史起点"],
      [1, "project", "创建对象"],
    ]);
  });

  it("keeps interleaved Editor and Project-only commands in user order", () => {
    const s0 = token();
    const s1 = token();
    const s2 = token();
    const view = combineHistoryTimeline(
      [origin(), command(1, "放置"), command(2, "移动")],
      1,
      [checkpoint("创建对象", s1, s1)],
      [],
      cursorLookup([s0, s1, s2]),
    );

    expect(view.cursor).toBe(2);
    expect(view.requiresCoordinatedTraversal).toBe(true);
    expect(view.timeline.map((entry) => entry.label)).toEqual([
      "历史起点",
      "放置",
      "创建对象",
      "移动",
    ]);
  });

  it("collapses Editor transitions owned by one composite Project command", () => {
    const s0 = token();
    const s1 = token();
    const s2 = token();
    const view = combineHistoryTimeline(
      [
        origin(),
        command(1, "内部移动", { byteSize: 12, actorChangeCount: 2 }),
        command(2, "内部连接", { byteSize: 8, actorChangeCount: 0, linksChanged: true }),
      ],
      2,
      [checkpoint("解除预制件实例关联", s0, s2)],
      [],
      cursorLookup([s0, s1, s2]),
    );

    expect(view.cursor).toBe(1);
    expect(view.requiresCoordinatedTraversal).toBe(true);
    expect(view.timeline).toEqual([
      origin(),
      expect.objectContaining({
        cursor: 1,
        kind: "project",
        label: "解除预制件实例关联",
        byteSize: 20,
        actorChangeCount: 2,
        linksChanged: true,
      }),
    ]);
  });

  it("orders multiple Project-only redo entries chronologically", () => {
    const s0 = token();
    const a = checkpoint("创建对象", s0, s0);
    const b = checkpoint("创建预制件", s0, s0);
    const c = checkpoint("放置预制件实例", s0, s0);
    const view = combineHistoryTimeline(
      [origin()],
      0,
      [a],
      [c, b],
      cursorLookup([s0]),
    );

    expect(view.cursor).toBe(1);
    expect(view.requiresCoordinatedTraversal).toBe(true);
    expect(view.timeline.map((entry) => entry.label)).toEqual([
      "历史起点",
      "创建对象",
      "创建预制件",
      "放置预制件实例",
    ]);
  });

  it("leaves projection coverage represented by its Editor command", () => {
    const s0 = token();
    const s1 = token();
    const view = combineHistoryTimeline(
      [origin(), command(1, "删除 1 个")],
      1,
      [checkpoint("删除 1 个", s0, s1, true)],
      [],
      cursorLookup([s0, s1]),
    );

    expect(view.cursor).toBe(1);
    expect(view.requiresCoordinatedTraversal).toBe(true);
    expect(view.timeline.map((entry) => [entry.kind, entry.label])).toEqual([
      ["origin", "历史起点"],
      ["command", "删除 1 个"],
    ]);
  });

  it("keeps a partially evicted composite command as one visible barrier", () => {
    const evictedBefore = token();
    const retainedOrigin = token();
    const afterComposite = token();
    const view = combineHistoryTimeline(
      [origin(), command(1, "内部连接")],
      1,
      [checkpoint("解除全部预制件实例关联", evictedBefore, afterComposite)],
      [],
      cursorLookup([retainedOrigin, afterComposite]),
    );

    expect(view.requiresCoordinatedTraversal).toBe(true);
    expect(view.timeline.map((entry) => [entry.kind, entry.label])).toEqual([
      ["origin", "历史起点"],
      ["project", "解除全部预制件实例关联"],
    ]);
  });

  it("ignores an abandoned Project redo target without locking Editor jumps", () => {
    const beforeProject = token();
    const abandonedAfter = token();
    const afterNewEditorBranch = token();
    const view = combineHistoryTimeline(
      [origin(), command(1, "新分支编辑")],
      1,
      [],
      [checkpoint("创建对象", beforeProject, abandonedAfter)],
      cursorLookup([beforeProject, afterNewEditorBranch]),
    );

    expect(view.requiresCoordinatedTraversal).toBe(false);
    expect(view.timeline.map((entry) => entry.label)).toEqual(["历史起点", "新分支编辑"]);
  });
});
