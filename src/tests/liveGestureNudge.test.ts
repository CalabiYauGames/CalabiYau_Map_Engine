import { PerspectiveCamera, Ray, Vector3 } from "three";
import { describe, expect, it, vi } from "vitest";
import { actorCell } from "../editor/actors";
import { cellCentre, type Cell, type CellBox } from "../editor/cells";
import { PlaneDrag } from "../editor/drag";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { FaceDrag, type RegionFace } from "../editor/region";
import { SceneController, type EditHit, type EditModifiers } from "../scene/SceneController";
import { useShortcutStore } from "../state/shortcutStore";

type ControllerInternals = Record<string, any>;

const GRID = { x: 8, y: 8, z: 8 };
const MODIFIERS: EditModifiers = { shift: false, ctrl: false, alt: false, repeat: false };

function downAt(cell: Cell): Ray {
  const centre = cellCentre(cell);
  return new Ray(
    new Vector3(centre[0], 20, centre[2]),
    new Vector3(0, -1, 0),
  );
}

function planeDrag(anchor: Cell): PlaneDrag {
  return new PlaneDrag(downAt(anchor), {
    cell: [...anchor],
    normal: { x: 0, y: 1, z: 0 },
    settled: true,
  }, null, GRID);
}

function hit(cell: Cell): EditHit {
  return {
    id: 1,
    cell: [...cell],
    hitCell: [...cell],
    onSurface: true,
    planeAxis: 2,
  };
}

function harness(): {
  controller: ControllerInternals;
  onEditDrag: ReturnType<typeof vi.fn>;
  onEditCommit: ReturnType<typeof vi.fn>;
  onEditPick: ReturnType<typeof vi.fn>;
} {
  const camera = new PerspectiveCamera();
  camera.position.set(4, 10, 4);
  camera.lookAt(0, 0, 0);
  const controller = Object.create(SceneController.prototype) as ControllerInternals;
  const onEditDrag = vi.fn();
  const onEditCommit = vi.fn();
  const onEditPick = vi.fn();
  Object.assign(controller, {
    callbacks: { onEditDrag, onEditCommit, onEditPick },
    gesture: null,
    pointRegion: null,
    mapGrid: GRID,
    selectionCells: [],
    selectionPreviewEntries: [],
    regionBox: null,
    regionFace: null,
    regionOutline: null,
    hoveredFace: null,
    hoveredHandle: null,
    transformOrigin: null,
    transformMode: "translate",
    hoverTone: "add",
    touchPrimary: { cancel: vi.fn(() => false) },
    camera,
    moveForward: new Vector3(),
    gizmos: {
      setSelectionOffset: vi.fn(),
      setSelection: vi.fn(),
      setRegionBox: vi.fn(),
      setRegion: vi.fn(),
      setTransform: vi.fn(),
      setTransformHighlight: vi.fn(),
    },
    showHover: vi.fn(),
  });
  return { controller, onEditDrag, onEditCommit, onEditPick };
}

function latestDrag(spy: ReturnType<typeof vi.fn>): unknown {
  return spy.mock.calls.at(-1)?.[0];
}

describe("live gesture arrow nudging", () => {
  it("routes a rebound repeating key through SceneController before commit", () => {
    const { controller, onEditDrag, onEditCommit } = harness();
    const gesture = {
      kind: "move",
      hit: hit([2, 2, 0]),
      drag: planeDrag([2, 2, 0]),
      delta: [0, 0, 0] as Cell,
      modifiers: MODIFIERS,
      keyboardOffset: [0, 0, 0] as Cell,
    };
    controller.gesture = gesture;
    controller.selectionCells = [[2, 2, 0]];
    const shortcut = useShortcutStore.getState();
    shortcut.setBinding("editor-move-left", {
      code: "KeyJ",
      primary: false,
      alt: false,
      shift: false,
    });
    try {
      const first = new KeyboardEvent("keydown", { code: "KeyJ", key: "j", cancelable: true });
      controller.handleKeyDown(first);
      const repeated = new KeyboardEvent("keydown", { code: "KeyJ", key: "j", repeat: true, cancelable: true });
      controller.handleKeyDown(repeated);
      expect(first.defaultPrevented).toBe(true);
      expect(repeated.defaultPrevented).toBe(true);
      expect(controller.hasActiveEditGesture()).toBe(true);
      expect(latestDrag(onEditDrag)).toEqual({ kind: "move", delta: [2, 0, 0] });
      expect(onEditCommit).not.toHaveBeenCalled();
    } finally {
      useShortcutStore.getState().resetBinding("editor-move-left");
    }
  });

  it("turns live arrow nudges with the current camera heading", () => {
    const { controller, onEditDrag } = harness();
    controller.camera.position.set(4, 4, 0);
    controller.camera.lookAt(0, 0, 0);
    controller.gesture = {
      kind: "move",
      hit: hit([2, 2, 0]),
      drag: planeDrag([2, 2, 0]),
      delta: [0, 0, 0] as Cell,
      modifiers: MODIFIERS,
      keyboardOffset: [0, 0, 0] as Cell,
    };
    controller.selectionCells = [[2, 2, 0]];

    controller.handleKeyDown(new KeyboardEvent("keydown", {
      code: "ArrowUp", key: "ArrowUp", cancelable: true,
    }));

    expect(latestDrag(onEditDrag)).toEqual({ kind: "move", delta: [1, 0, 0] });
  });

  it("retains repeated move nudges across the next pointer frame and commits once", () => {
    const { controller, onEditDrag, onEditCommit } = harness();
    const drag = planeDrag([2, 2, 0]);
    const gesture = {
      kind: "move",
      hit: hit([2, 2, 0]),
      drag,
      delta: [0, 0, 0] as Cell,
      modifiers: MODIFIERS,
      keyboardOffset: [0, 0, 0] as Cell,
    };
    controller.gesture = gesture;
    controller.selectionCells = [[2, 2, 0]];

    // Native key repeat is simply another keydown and remains preview-only.
    controller.nudgeLivePreview([1, 0, 0]);
    controller.nudgeLivePreview([1, 0, 0]);
    expect(latestDrag(onEditDrag)).toEqual({ kind: "move", delta: [2, 0, 0] });
    expect(onEditCommit).not.toHaveBeenCalled();

    expect(drag.track(downAt([3, 2, 0]))).toBe(true);
    controller.refreshGesture(gesture);
    expect(latestDrag(onEditDrag)).toEqual({ kind: "move", delta: [3, 0, 0] });
    expect(gesture.keyboardOffset).toEqual([2, 0, 0]);

    controller.commitGesture(gesture);
    expect(onEditCommit).toHaveBeenCalledTimes(1);
    expect(onEditCommit).toHaveBeenCalledWith(
      { kind: "move", delta: [3, 0, 0] },
      MODIFIERS,
    );
  });

  it("turns every preview keydown into one model history step on release", () => {
    const { buffer } = encodeOverlay([{
      id: 0,
      actorId: 10,
      itemId: 1,
      color: null,
      params: [],
      transform: { mode: 1 as const, cell: [2, 2, 0] as const, rotationIndex: 0 },
    }]);
    const model = new EditorModel(buffer, GRID);
    model.select([0]);
    const before = model.historyCursor;
    const original = actorCell(model.persistentTransformOf(model.actor(0)!));
    const { controller, onEditCommit } = harness();
    const gesture = {
      kind: "move",
      hit: hit([2, 2, 0]),
      drag: planeDrag([2, 2, 0]),
      delta: [0, 0, 0] as Cell,
      modifiers: MODIFIERS,
      keyboardOffset: [0, 0, 0] as Cell,
    };
    controller.gesture = gesture;
    controller.selectionCells = [[2, 2, 0]];
    onEditCommit.mockImplementation((commit) => {
      if (commit.kind === "move") model.move(model.selection, commit.delta);
    });

    controller.nudgeLivePreview([1, 0, 0]);
    controller.nudgeLivePreview([1, 0, 0]);
    controller.nudgeLivePreview([0, 1, 0]);
    expect(model.historyCursor).toBe(before);
    controller.commitGesture(gesture);
    expect(model.historyCursor).toBe(before + 1);
    expect(actorCell(model.persistentTransformOf(model.actor(0)!))).toEqual([4, 3, 0]);
    expect(model.undo()).toBe(true);
    expect(model.historyCursor).toBe(before);
    expect(actorCell(model.persistentTransformOf(model.actor(0)!))).toEqual(original);
  });

  it("stops at the selection boundary without accumulating hidden key presses", () => {
    const { controller, onEditDrag } = harness();
    const gesture = {
      kind: "move",
      hit: hit([6, 2, 0]),
      drag: planeDrag([6, 2, 0]),
      delta: [0, 0, 0] as Cell,
      modifiers: MODIFIERS,
      keyboardOffset: [0, 0, 0] as Cell,
    };
    controller.gesture = gesture;
    controller.selectionCells = [[6, 2, 0]];

    controller.nudgeLivePreview([1, 0, 0]);
    expect(gesture.delta).toEqual([1, 0, 0]);
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    expect(onEditDrag).toHaveBeenCalledTimes(1);

    // A pointer frame can temporarily consume the visual offset at the edge,
    // but neither that frame nor a refused key may rewrite the saved +1.
    expect(gesture.drag.track(downAt([7, 2, 0]))).toBe(true);
    controller.refreshGesture(gesture);
    controller.nudgeLivePreview([-1, 0, 0]);
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    expect(gesture.drag.track(downAt([6, 2, 0]))).toBe(true);
    controller.refreshGesture(gesture);
    expect(gesture.delta).toEqual([1, 0, 0]);
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);

    controller.nudgeLivePreview([1, 0, 0]);
    controller.nudgeLivePreview([1, 0, 0]);
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    // Back away once the pointer is home: one accepted key is exactly one step.
    controller.nudgeLivePreview([-1, 0, 0]);
    expect(gesture.delta).toEqual([0, 0, 0]);
    expect(gesture.keyboardOffset).toEqual([0, 0, 0]);
  });

  it("keeps a dragged region offset when the pointer supplies a new far corner", () => {
    const { controller, onEditDrag, onEditCommit } = harness();
    const drag = planeDrag([2, 2, 0]);
    expect(drag.track(downAt([4, 4, 0]))).toBe(true);
    const gesture = {
      kind: "region",
      drag,
      hit: hit([2, 2, 0]),
      target: "hitCell",
      replanted: false,
      modifiers: MODIFIERS,
      moved: true,
      keyboardOffset: [0, 0, 0] as Cell,
    };
    controller.gesture = gesture;

    controller.nudgeLivePreview([1, 0, 0]);
    expect(latestDrag(onEditDrag)).toMatchObject({
      kind: "region",
      box: { min: [3, 2, 0], max: [5, 4, 0] },
    });

    expect(drag.track(downAt([7, 4, 0]))).toBe(true);
    controller.refreshGesture(gesture);
    expect(latestDrag(onEditDrag)).toMatchObject({
      kind: "region",
      box: { min: [2, 2, 0], max: [7, 4, 0] },
    });
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    controller.nudgeLivePreview([-1, 0, 0]);
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    expect(drag.track(downAt([4, 4, 0]))).toBe(true);
    controller.refreshGesture(gesture);
    expect(latestDrag(onEditDrag)).toMatchObject({
      box: { min: [3, 2, 0], max: [5, 4, 0] },
    });
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    expect(onEditCommit).not.toHaveBeenCalled();
  });

  it("moves and finishes a two-point region with the displayed offset", () => {
    const { controller, onEditDrag, onEditCommit } = harness();
    controller.pointRegion = {
      anchor: [2, 2, 0],
      point: [4, 3, 0],
      box: { min: [2, 2, 0], max: [4, 3, 0] },
      axis: 2,
      target: "hitCell",
      keyboardOffset: [0, 0, 0],
    };

    controller.nudgeLivePreview([1, 0, 0]);
    expect(latestDrag(onEditDrag)).toMatchObject({
      kind: "region",
      box: { min: [3, 2, 0], max: [5, 3, 0] },
      awaitingSecondPoint: true,
    });

    controller.advancePointRegion(hit([7, 4, 0]));
    expect(latestDrag(onEditDrag)).toMatchObject({ box: { min: [2, 2, 0], max: [7, 4, 0] } });
    controller.nudgeLivePreview([-1, 0, 0]);
    expect(controller.pointRegion.keyboardOffset).toEqual([1, 0, 0]);

    controller.advancePointRegion(hit([4, 4, 0]));
    expect(latestDrag(onEditDrag)).toMatchObject({
      box: { min: [3, 2, 0], max: [5, 4, 0] },
    });
    expect(controller.pointRegion.keyboardOffset).toEqual([1, 0, 0]);

    controller.finishPointRegion(hit([5, 5, 0]), MODIFIERS);
    expect(onEditCommit).toHaveBeenCalledTimes(1);
    expect(onEditCommit.mock.calls[0][0]).toMatchObject({
      kind: "region",
      box: { min: [3, 2, 0], max: [6, 5, 0] },
    });
  });

  it("cancels a waiting second point without creating a commit", () => {
    const { controller, onEditDrag, onEditCommit } = harness();
    controller.pointRegion = {
      anchor: [2, 2, 0],
      point: [4, 4, 0],
      box: { min: [2, 2, 0], max: [4, 4, 0] },
      axis: 2,
      target: "hitCell",
      keyboardOffset: [1, 0, 0],
    };
    expect(controller.hasActiveEditGesture()).toBe(true);
    expect(controller.cancelPointRegion()).toBe(true);
    expect(controller.hasActiveEditGesture()).toBe(false);
    expect(latestDrag(onEditDrag)).toBeNull();
    expect(onEditCommit).not.toHaveBeenCalled();
  });

  it("tears down a pointer-cancelled preview without treating it as release", () => {
    const { controller, onEditDrag, onEditCommit } = harness();
    controller.gesture = {
      kind: "move",
      hit: hit([2, 2, 0]),
      drag: planeDrag([2, 2, 0]),
      delta: [2, 0, 0],
      modifiers: MODIFIERS,
      keyboardOffset: [2, 0, 0],
    };
    controller.pointerId = 9;
    controller.releasePointer = vi.fn(() => { controller.pointerId = null; });

    controller.handlePointerCancel({ pointerId: 9 } as PointerEvent);
    expect(controller.gesture).toBeNull();
    expect(latestDrag(onEditDrag)).toBeNull();
    expect(onEditCommit).not.toHaveBeenCalled();
  });

  it("retains a whole-box nudge while a face continues following the pointer", () => {
    const { controller, onEditDrag, onEditCommit } = harness();
    const box: CellBox = { min: [2, 2, 1], max: [4, 4, 2] };
    const face: RegionFace = { axis: 0, side: 1 };
    const gesture = {
      kind: "face",
      drag: new FaceDrag(box, face, 0),
      pointerBox: box,
      box,
      face,
      gear: { fromX: 0, fromY: 0, base: 0, x: 1, y: 0 },
      modifiers: MODIFIERS,
      keyboardOffset: [0, 0, 0] as Cell,
    };
    controller.gesture = gesture;

    controller.nudgeLivePreview([1, 0, 0]);
    expect(latestDrag(onEditDrag)).toEqual({
      kind: "face",
      box: { min: [3, 2, 1], max: [5, 4, 2] },
      face,
    });

    controller.advanceFace(gesture, 3, 0);
    expect(latestDrag(onEditDrag)).toEqual({
      kind: "face",
      box: { min: [2, 2, 1], max: [7, 4, 2] },
      face,
    });
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    controller.nudgeLivePreview([-1, 0, 0]);
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    controller.advanceFace(gesture, 0, 0);
    expect(latestDrag(onEditDrag)).toEqual({
      kind: "face",
      box: { min: [3, 2, 1], max: [5, 4, 2] },
      face,
    });
    expect(gesture.keyboardOffset).toEqual([1, 0, 0]);
    expect(onEditCommit).not.toHaveBeenCalled();
  });
});
