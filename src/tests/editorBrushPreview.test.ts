import { describe, expect, it } from "vitest";
import {
  MAX_PLACEMENT_GHOST_ACTORS,
  placementBrushPreviewActors,
  placementGhostActorsOrNull,
  placementPairCellAvailable,
} from "../editor/brushPreview";
import { encodeOverlay } from "../editor/overlay";
import { EditorModel } from "../editor/model";
import type { PendingPair } from "../state/editorStore";

const GRID = { x: 12, y: 12, z: 2 };

function modelWith(cell: readonly [number, number, number] | null): EditorModel {
  const actors = cell === null ? [] : [{
    id: 0,
    actorId: 0,
    itemId: 7,
    color: null,
    params: [],
    transform: { mode: 1 as const, cell: [...cell] as [number, number, number], rotationIndex: 0 },
  }];
  return new EditorModel(encodeOverlay(actors).buffer, GRID);
}

function modelWithLinkedPair(main: readonly [number, number, number], partner: readonly [number, number, number]): EditorModel {
  const model = modelWith(null);
  const placed = model.placePair({
    main: { cell: [...main], itemId: 112, rotationIndex: 0, color: null },
    partner: { cell: [...partner], itemId: 113, rotationIndex: 0, color: null },
  });
  if (!placed) throw new Error("failed to arrange linked preview fixture");
  return model;
}

const pending: PendingPair = {
  itemId: 112,
  partnerItemId: 113,
  cell: [2, 2, 0],
  rotationIndex: 1,
  color: null,
};

describe("placement brush previews", () => {
  it("keeps exact actor geometry through the placement ghost limit", () => {
    const actors = Array.from({ length: MAX_PLACEMENT_GHOST_ACTORS }, (_, index) => ({ index }));
    expect(placementGhostActorsOrNull(actors)).toBe(actors);
  });

  it("uses outline-only preview above the limit without truncating the requested actors", () => {
    const actors = Array.from({ length: MAX_PLACEMENT_GHOST_ACTORS + 1 }, (_, index) => ({ index }));
    expect(placementGhostActorsOrNull(actors)).toBeNull();
    expect(actors).toHaveLength(MAX_PLACEMENT_GHOST_ACTORS + 1);
  });

  it("stops before constructing Actor ghosts for a broad brush", () => {
    const cells = Array.from({ length: MAX_PLACEMENT_GHOST_ACTORS + 1 }, (_, index) => (
      [index, 0, 0] as [number, number, number]
    ));
    const preview = placementBrushPreviewActors({
      cells,
      itemId: 9,
      rotationIndex: 0,
      color: [255, 255, 255],
      pendingPair: null,
      policy: "replace",
      model: modelWith(null),
      itemParams: null,
    });
    expect(preview).toMatchObject({ actors: [], persistentCount: 0, targetValid: true });
  });

  it("uses the same endpoint rule before a kit is armed", () => {
    expect(placementPairCellAvailable(modelWith(null), pending.cell, "gaps")).toBe(true);
    expect(placementPairCellAvailable(modelWith(pending.cell), pending.cell, "gaps")).toBe(false);
    expect(placementPairCellAvailable(modelWith(pending.cell), pending.cell, "replace")).toBe(true);
    expect(placementPairCellAvailable(
      modelWithLinkedPair(pending.cell, [3, 2, 0]),
      pending.cell,
      "replace",
    )).toBe(false);
  });

  it.each([
    ["gaps occupied", "gaps", modelWith(pending.cell), false],
    ["replace linked", "replace", modelWithLinkedPair(pending.cell, [3, 2, 0]), false],
    ["replace ordinary", "replace", modelWith(pending.cell), true],
  ] as const)("applies the endpoint rule to a kit's first %s preview", (_case, policy, model, valid) => {
    const preview = placementBrushPreviewActors({
      cells: [pending.cell],
      itemId: pending.itemId,
      rotationIndex: 0,
      color: [255, 255, 255],
      pendingPair: null,
      pairConstrained: true,
      policy,
      model,
      itemParams: null,
    });

    expect(preview.targetValid).toBe(valid);
    expect(preview.actors).toHaveLength(valid ? 1 : 0);
  });

  it("shows only cells that gaps mode would fill while keeping the full target valid", () => {
    const preview = placementBrushPreviewActors({
      cells: [[1, 0, 0], [2, 0, 0], [3, 0, 0]],
      itemId: 9,
      rotationIndex: 2,
      color: [1, 2, 3],
      pendingPair: null,
      policy: "gaps",
      model: modelWith([2, 0, 0]),
      itemParams: null,
    });

    expect(preview.targetValid).toBe(true);
    expect(preview.persistentCount).toBe(0);
    expect(preview.actors.map((actor) => actor.transform.mode === 1 && actor.transform.cell)).toEqual([
      [1, 0, 0], [3, 0, 0],
    ]);
  });

  it("keeps the fixed kit half but hides its partner unless both gaps are free", () => {
    const occupiedMain = placementBrushPreviewActors({
      cells: [[8, 8, 0]],
      itemId: pending.itemId,
      rotationIndex: 0,
      color: [255, 255, 255],
      pendingPair: pending,
      policy: "gaps",
      model: modelWith(pending.cell),
      itemParams: null,
    });
    expect(occupiedMain.targetValid).toBe(false);
    expect(occupiedMain.persistentCount).toBe(1);
    expect(occupiedMain.actors).toHaveLength(1);

    const free = placementBrushPreviewActors({
      cells: [[8, 8, 0]],
      itemId: pending.itemId,
      rotationIndex: 0,
      color: [255, 255, 255],
      pendingPair: pending,
      policy: "gaps",
      model: modelWith(null),
      itemParams: null,
    });
    expect(free.targetValid).toBe(true);
    expect(free.actors).toHaveLength(2);
  });

  it("rejects a kit partner on its fixed main cell in either policy", () => {
    for (const policy of ["replace", "gaps"] as const) {
      const preview = placementBrushPreviewActors({
        cells: [pending.cell],
        itemId: pending.itemId,
        rotationIndex: 0,
        color: [255, 255, 255],
        pendingPair: pending,
        policy,
        model: modelWith(null),
        itemParams: null,
      });
      expect(preview.targetValid).toBe(false);
      expect(preview.actors).toHaveLength(1);
    }
  });

  it("lets replace preview cover ordinary occupants", () => {
    const preview = placementBrushPreviewActors({
      cells: [[8, 8, 0]],
      itemId: pending.itemId,
      rotationIndex: 0,
      color: [255, 255, 255],
      pendingPair: pending,
      policy: "replace",
      model: modelWith([8, 8, 0]),
      itemParams: null,
    });

    expect(preview.targetValid).toBe(true);
    expect(preview.actors).toHaveLength(2);
  });

  it.each([
    ["fixed main", modelWithLinkedPair([2, 2, 0], [3, 2, 0]), [8, 8, 0]],
    ["moving target", modelWithLinkedPair([8, 8, 0], [9, 8, 0]), [8, 8, 0]],
  ] as const)("rejects replace preview over a linked occupant at the %s", (_half, model, target) => {
    const preview = placementBrushPreviewActors({
      cells: [[...target]],
      itemId: pending.itemId,
      rotationIndex: 0,
      color: [255, 255, 255],
      pendingPair: pending,
      policy: "replace",
      model,
      itemParams: null,
    });

    expect(preview.targetValid).toBe(false);
    expect(preview.persistentCount).toBe(1);
    expect(preview.actors).toHaveLength(1);
  });
});
