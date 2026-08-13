import { describe, expect, it } from "vitest";
import { placementPreviewActors } from "../editor/placementPreview";
import type { PendingPair } from "../state/editorStore";

describe("placement preview actors", () => {
  it("keeps an ordinary item following the hovered cell", () => {
    expect(placementPreviewActors(
      [4, 5, 6],
      10,
      3,
      [12, 34, 56],
      null,
      { 10: [7, 8] },
    )).toEqual([{
      id: -1,
      itemId: 10,
      actorId: 0,
      color: [12, 34, 56],
      params: [7, 8],
      transform: { mode: 1, cell: [4, 5, 6], rotationIndex: 3 },
    }]);
  });

  it.each([
    [112, 113],
    [89, 92],
  ] as const)("keeps the first kit half (%s -> %s) visible while its partner follows the pointer", (
    itemId,
    partnerItemId,
  ) => {
    const pending: PendingPair = {
      itemId,
      partnerItemId,
      cell: [2, 3, 4],
      rotationIndex: 1,
      color: null,
    };

    expect(placementPreviewActors(
      [9, 8, 7],
      itemId,
      3,
      [255, 0, 0],
      pending,
      { [itemId]: [11], [partnerItemId]: [22] },
    )).toEqual([
      {
        id: -1,
        itemId,
        actorId: 0,
        color: null,
        params: [11],
        transform: { mode: 1, cell: [2, 3, 4], rotationIndex: 1 },
      },
      {
        id: -2,
        itemId: partnerItemId,
        actorId: 0,
        color: null,
        params: [22],
        transform: { mode: 1, cell: [9, 8, 7], rotationIndex: 3 },
      },
    ]);

    const withoutTarget = placementPreviewActors(
      null,
      itemId,
      0,
      [0, 255, 0],
      pending,
      { [itemId]: [11], [partnerItemId]: [22] },
    );
    expect(withoutTarget).toHaveLength(1);
    expect(withoutTarget[0]).toEqual({
      id: -1,
      itemId,
      actorId: 0,
      color: null,
      params: [11],
      transform: { mode: 1, cell: [2, 3, 4], rotationIndex: 1 },
    });

    const movedTarget = placementPreviewActors(
      [7, 6, 5],
      itemId,
      2,
      [0, 0, 255],
      pending,
      { [itemId]: [11], [partnerItemId]: [22] },
    );
    expect(movedTarget[0]).toEqual(withoutTarget[0]);
    expect(movedTarget[1]?.transform).toEqual({ mode: 1, cell: [7, 6, 5], rotationIndex: 2 });
  });
});
