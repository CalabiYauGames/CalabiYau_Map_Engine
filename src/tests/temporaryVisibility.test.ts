import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { EditorActor } from "../editor/actors";
import { actorRenderChange, makeRenderDelta } from "../editor/editDelta";
import { Box3, Vector3 } from "three";
import { RenderInvalidation } from "../scene/renderInvalidation";
import { SceneController } from "../scene/SceneController";
import {
  resolveTemporaryHidden,
  temporaryVisibilityTargets,
  useTemporaryVisibilityStore,
  type TemporaryVisibilityModel,
} from "../state/temporaryVisibilityStore";
import { TopToolbar, type TemporaryVisibilityToolbarState } from "../ui/TopToolbar";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type ControllerInternals = Record<string, any>;

const numeric = (ids: Iterable<number>): number[] => [...ids].sort((a, b) => a - b);

/** Ids 0..9 are live; -1..-3 are one Prefab instance "p1", -4 is instance "p2". */
function fakeModel(live: Set<number> = new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, -1, -2, -3, -4])): TemporaryVisibilityModel {
  const owners = new Map<number, string>([[-1, "p1"], [-2, "p1"], [-3, "p1"], [-4, "p2"]]);
  return {
    actor: (id) => (live.has(id) ? { id } : null),
    projectedActorIds: (ownerId) => [...owners]
      .filter(([id, owner]) => live.has(id) && (ownerId === undefined || owner === ownerId))
      .map(([id]) => id),
    projectedOwnerId: (id) => (live.has(id) ? owners.get(id) ?? null : null),
  };
}

function actor(id: number, cell: readonly [number, number, number]): EditorActor {
  return {
    id,
    itemId: 1,
    actorId: 100 + id,
    transform: { mode: 1, cell: [...cell], rotationIndex: 0 },
    color: null,
    params: [],
  };
}

describe("临时显示开关的目标归纳", () => {
  it("records a fully selected Prefab instance by owner and everything else by id", () => {
    const targets = temporaryVisibilityTargets(fakeModel(), [3, 4, -1, -2, -3, -4]);
    expect(numeric(targets.actorIds)).toEqual([3, 4]);
    expect([...targets.prefabInstanceIds].sort()).toEqual(["p1", "p2"]);
  });

  it("keeps a partly selected Prefab instance as its selected members", () => {
    const targets = temporaryVisibilityTargets(fakeModel(), [-1, -2]);
    expect(numeric(targets.actorIds)).toEqual([-2, -1]);
    expect(targets.prefabInstanceIds.size).toBe(0);
  });

  it("resolves hidden instances to members projected after they were hidden", () => {
    const live = new Set([1, -1, -2]);
    const model = fakeModel(live);
    const hidden = { actorIds: new Set([1, 5]), prefabInstanceIds: new Set(["p1"]) };
    expect(numeric(resolveTemporaryHidden(model, hidden))).toEqual([-2, -1, 1]);
    live.add(-3);
    expect(numeric(resolveTemporaryHidden(model, hidden))).toEqual([-3, -2, -1, 1]);
  });
});

describe("临时显示开关的会话状态", () => {
  it("hides, shows by selection, and shows everything per model", () => {
    const store = useTemporaryVisibilityStore.getState();
    const model = fakeModel();
    const other = fakeModel();
    const revision = useTemporaryVisibilityStore.getState().revision;

    store.hide(model, [2, 3, -1, -2, -3]);
    expect(numeric(resolveTemporaryHidden(model, store.hiddenFor(model)))).toEqual([-3, -2, -1, 2, 3]);
    expect(resolveTemporaryHidden(other, store.hiddenFor(other)).size).toBe(0);
    expect(useTemporaryVisibilityStore.getState().revision).toBe(revision + 1);

    // Any member of a hidden instance brings the whole instance back.
    store.show(model, [-2]);
    expect(numeric(resolveTemporaryHidden(model, store.hiddenFor(model)))).toEqual([2, 3]);

    expect(numeric(store.showAll(model))).toEqual([2, 3]);
    expect(resolveTemporaryHidden(model, store.hiddenFor(model)).size).toBe(0);
    expect(store.showAll(model)).toEqual([]);
  });

  it("does not bump the revision for a no-op", () => {
    const store = useTemporaryVisibilityStore.getState();
    const model = fakeModel();
    store.hide(model, [7]);
    const revision = useTemporaryVisibilityStore.getState().revision;
    store.hide(model, [7]);
    store.show(model, [8]);
    expect(useTemporaryVisibilityStore.getState().revision).toBe(revision);
  });
});

describe("SceneController 临时隐藏过滤", () => {
  it("folds hidden ids into the reset as absences on every layer", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const edited = actor(-1, [1, 0, 1]);
    const hiddenEdited = actor(-2, [2, 0, 1]);
    const PROJECTED_ID = 1 << 30;
    const projected = actor(PROJECTED_ID, [3, 0, 1]);
    const resetEdits = vi.fn();
    const upsert = vi.fn();
    const setHiddenRecords = vi.fn();
    const rebuildFreeActorIndexes = vi.fn();
    Object.assign(controller, {
      prefabStageActive: false,
      overlaySession: null,
      overlayRevisions: { actors: 0, selection: 0, links: 0, header: 0 },
      overlayActorIds: new Map(),
      overlay: { clear: vi.fn(), upsert },
      voxels: { resetEdits, has: vi.fn(() => false) },
      actors: { setHiddenRecords },
      sourceGlassActors: [],
      sourceFreeActorIds: new Set([10, 11, 12]),
      rebuildFreeActorIndexes,
      invalidation: new RenderInvalidation(),
      updateDepthPass: vi.fn(),
      invalidateHover: vi.fn(),
      hiddenBounds: new Map(),
      boundsOf: vi.fn(() => false),
    });

    expect(controller.resetEditOverlay(
      3,
      { actors: 1, selection: 0, links: 0, header: 0 },
      [edited, hiddenEdited, projected],
      [12],
      new Set([11, -2, PROJECTED_ID]),
    )).toBe(true);

    // The projected id is positive but is not a source record.
    expect(resetEdits).toHaveBeenCalledWith([edited], [12, 11]);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith(edited);
    expect(setHiddenRecords).toHaveBeenCalledWith([12, 11]);
    expect(numeric(rebuildFreeActorIndexes.mock.calls[0][0] as Set<number>)).toEqual([-1, 10]);
  });

  it("keeps the selection outline where a hidden actor stood, but not its links", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const stood = new Box3(new Vector3(-2, 0, -2), new Vector3(-1, 1, -1));
    let drawn = true;
    const setSelection = vi.fn();
    const clearSelection = vi.fn();
    Object.assign(controller, {
      overlaySession: 3,
      hiddenBounds: new Map(),
      overlay: { boundsOf: vi.fn((id: number, target: Box3) => (id === -1 && drawn ? (target.copy(stood), true) : false)) },
      voxels: null,
      actors: { worldBoundsOf: vi.fn(() => false) },
      gizmos: { setSelectionOffset: vi.fn(), setSelection },
      selectedIndex: -1,
      clearSelection,
    });

    expect(controller.setTemporaryHiddenIds(new Set([-1]))).toBe(true);
    drawn = false;
    const box = new Box3();
    expect(controller.boundsOf(-1, box)).toBe(false);
    controller.setEditSelection([-1]);
    const [boxes] = setSelection.mock.calls.at(-1) as [Box3[]];
    expect(boxes).toHaveLength(1);
    expect(boxes[0].equals(stood)).toBe(true);
    // The read-only pick is kept too: the next press shows it again.
    expect(clearSelection).not.toHaveBeenCalled();
    expect(controller.selectedIndex).toBe(-1);

    controller.setTemporaryHiddenIds(new Set());
    expect(controller.hiddenBounds.size).toBe(0);
  });

  it("skips deltas for hidden ids and forces a reset when the set changes", () => {
    const controller = Object.create(SceneController.prototype) as ControllerInternals;
    const upsert = vi.fn();
    Object.assign(controller, {
      invalidation: new RenderInvalidation(),
      overlaySession: 7,
      overlayRevisions: { actors: 0, selection: 0, links: 0, header: 0 },
      overlayActorIds: new Map(),
      overlay: {
        upsert,
        remove: vi.fn(() => false),
        has: vi.fn(() => false),
        boundsOf: vi.fn(() => false),
        placementBoundsOf: vi.fn(() => false),
      },
      voxels: { applyChanges: vi.fn(), has: vi.fn(() => false), cellOf: vi.fn(() => null) },
      hiddenBounds: new Map(),
      actors: {
        applyHiddenDiff: vi.fn(),
        worldBoundsOf: vi.fn(() => false),
        placementBoundsOf: vi.fn(() => false),
      },
      freeActors: { remove: vi.fn(), upsert: vi.fn() },
      freePlacementSurfaces: { remove: vi.fn(), upsert: vi.fn() },
      sourceFreeActorIds: new Set(),
      updateDepthPass: vi.fn(),
      invalidateHover: vi.fn(),
    });

    // Changing the set breaks continuity: the caller must rebase.
    expect(controller.setTemporaryHiddenIds(new Set([-1]))).toBe(true);
    expect(controller.overlaySession).toBeNull();
    expect(controller.setTemporaryHiddenIds(new Set([-1]))).toBe(false);

    controller.overlaySession = 7;
    const moved = actor(-1, [3, 0, 3]);
    const placed = actor(-5, [4, 0, 4]);
    const delta = makeRenderDelta(
      7,
      { actors: 0, selection: 0, links: 0, header: 0 },
      { actors: 1, selection: 0, links: 0, header: 0 },
      { actors: [actorRenderChange(-1, actor(-1, [2, 0, 2]), moved)!, actorRenderChange(-5, undefined, placed)!] },
    );
    expect(controller.applyEditDelta(delta)).toBe(true);
    expect(controller.voxels.applyChanges).toHaveBeenCalledWith([delta.actors[1]]);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledWith(placed);
  });
});

describe("临时显示开关按钮", () => {
  const render = (state: TemporaryVisibilityToolbarState): HTMLButtonElement => {
    const holder = document.body.appendChild(document.createElement("div"));
    const root = createRoot(holder);
    act(() => root.render(createElement(TopToolbar, {
      phase: "ready", hasScene: true, mapSettingsOpen: false, navmeshAvailable: true, navmeshVisible: false,
      gridVisible: false, temporaryVisibility: state, editing: true, editDirty: false, tool: "select",
      canUndo: false, canRedo: false, undoLabel: null, redoLabel: null,
      onOpen: vi.fn(), onMapSettings: vi.fn(), onRefresh: vi.fn(), onHome: vi.fn(), onToggleNavmesh: vi.fn(),
      onToggleGrid: vi.fn(), onToggleTemporaryVisibility: vi.fn(), onToggleEditing: vi.fn(), onTool: vi.fn(),
      onUndo: vi.fn(), onRedo: vi.fn(), onSave: vi.fn(),
    })));
    const button = holder.querySelector<HTMLButtonElement>('.tool-button[aria-label="临时显示开关"]')!;
    const snapshot = button.cloneNode(true) as HTMLButtonElement;
    act(() => root.unmount());
    holder.remove();
    return snapshot;
  };

  it("lights up with a selection or anything hidden, and is idle otherwise", () => {
    const idle = render({ selectedCount: 0, selectionHidden: false, hiddenCount: 0 });
    expect(idle.classList.contains("is-active")).toBe(false);
    expect(idle.disabled).toBe(true);
    const selected = render({ selectedCount: 2, selectionHidden: false, hiddenCount: 0 });
    expect(selected.classList.contains("is-active")).toBe(true);
    expect(selected.disabled).toBe(false);
    expect(selected.querySelector("svg.lucide-box")).not.toBeNull();
    const hidden = render({ selectedCount: 0, selectionHidden: false, hiddenCount: 3 });
    expect(hidden.classList.contains("is-active")).toBe(true);
  });

  it("switches to the struck-through box while what it acts on is hidden", () => {
    const visible = render({ selectedCount: 1, selectionHidden: false, hiddenCount: 4 });
    expect(visible.querySelector("svg.lucide-box")).not.toBeNull();
    expect(visible.querySelector("svg.lucide-box-off")).toBeNull();
    const selectedHidden = render({ selectedCount: 1, selectionHidden: true, hiddenCount: 4 });
    expect(selectedHidden.querySelector("svg.lucide-box-off")).not.toBeNull();
    expect(selectedHidden.classList.contains("is-active")).toBe(true);
    expect(selectedHidden.title).toContain("已隐藏，点击显示");
    const nothingSelected = render({ selectedCount: 0, selectionHidden: false, hiddenCount: 4 });
    expect(nothingSelected.querySelector("svg.lucide-box-off")).not.toBeNull();
  });
});
