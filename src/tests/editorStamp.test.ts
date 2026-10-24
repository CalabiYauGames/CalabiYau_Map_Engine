// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EditorActor } from "../editor/actors";
import type { Cell } from "../editor/cells";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { rotateStamp, sanitizeStamp, stampAnchor, stampBox, stampFrom, stampPlacements } from "../editor/stamp";

const GRID = { x: 128, y: 128, z: 128 };

function actor(id: number, cell: Cell, itemId = 1, rotationIndex = 0): EditorActor {
  return { id, itemId, actorId: 0, color: [10, 20, 30], params: [], transform: { mode: 1, cell, rotationIndex } };
}

/** The stamp an L of three blocks makes, wherever that L happens to sit. */
function ell(origin: Cell) {
  return stampFrom([
    actor(0, origin),
    actor(1, [origin[0] + 1, origin[1], origin[2]]),
    actor(2, [origin[0], origin[1] + 1, origin[2]], 121, 2),
  ], [], "样例地图", 1000);
}

describe("copying a group", () => {
  it("anchors it at its own corner, wherever it was", () => {
    const near = ell([0, 0, 0]);
    const far = ell([40, 60, 12]);
    expect(near?.size).toEqual([2, 2, 1]);
    // The same shape from a different corner of the map is the same stamp,
    // which is what lets it be pasted into a different map at all.
    expect(far?.actors).toEqual(near?.actors);
    expect(near?.actors[0].transform).toEqual({ mode: 1, cell: [0, 0, 0], rotationIndex: 0 });
    expect(near?.actors[2].transform).toEqual({ mode: 1, cell: [0, 1, 0], rotationIndex: 2 });
    expect(near?.label).toBe("样例地图");
  });

  it("has nothing to say about an empty selection", () => {
    expect(stampFrom([], [], "样例地图", 0)).toBeNull();
  });

  it("keeps only a selected path prefix and ignores ownerless diagnostics", () => {
    const copied = stampFrom(
      [actor(0, [0, 0, 0]), actor(1, [1, 0, 0]), actor(3, [3, 0, 0])],
      [
        { kind: "group", main: 0, children: [1, 2, 3] },
        { kind: "orphan", nodes: [1, 3] },
      ],
      "路径",
      0,
    );
    expect(copied?.links).toEqual([{ kind: "group", main: 0, children: [1] }]);
  });

  it("turns the shape and the blocks together, and comes back after four", () => {
    const stamp = ell([0, 0, 0]);
    if (!stamp) throw new Error("the fixture did not produce a stamp");
    const turned = rotateStamp(stamp, 1);
    // A quarter turn sends (dx, dy) to (-dy, dx), and the result is pushed back
    // against the origin, so a 2x2 footprint stays 2x2 but the blocks swap over.
    expect(turned.size).toEqual([2, 2, 1]);
    expect(turned.actors[0].transform).toEqual({ mode: 1, cell: [1, 0, 0], rotationIndex: 1 });
    expect(turned.actors[1].transform).toEqual({ mode: 1, cell: [1, 1, 0], rotationIndex: 1 });
    expect(turned.actors[2].transform).toEqual({ mode: 1, cell: [0, 0, 0], rotationIndex: 3 });
    expect(rotateStamp(rotateStamp(rotateStamp(turned, 1), 1), 1).actors).toEqual(stamp.actors);
  });

  it("swaps its footprint when a long shape turns", () => {
    const wide = stampFrom([actor(0, [0, 0, 0]), actor(1, [3, 0, 0])], [], "", 0);
    if (!wide) throw new Error("the fixture did not produce a stamp");
    expect(wide.size).toEqual([4, 1, 1]);
    expect(rotateStamp(wide, 1).size).toEqual([1, 4, 1]);
  });
});

describe("pasting it somewhere", () => {
  it("lands centred on the cursor and standing on it", () => {
    const stamp = ell([0, 0, 0]);
    if (!stamp) throw new Error("the fixture did not produce a stamp");
    // A 2x2x1 stamp under a cursor at (10, 10, 4): centred horizontally, and
    // sitting on the layer the cursor is on rather than starting there.
    expect(stampAnchor(stamp, [10, 10, 4])).toEqual([10, 10, 4]);
    const wide = stampFrom([actor(0, [0, 0, 0]), actor(1, [4, 0, 0])], [], "", 0);
    expect(stampAnchor(wide!, [10, 10, 4])).toEqual([8, 10, 4]);
    expect(stampBox(stamp, [10, 10, 4])).toEqual({ min: [10, 10, 4], max: [11, 11, 4] });
  });

  it("drops the group into a model as one undoable step", () => {
    const stamp = ell([0, 0, 0]);
    if (!stamp) throw new Error("the fixture did not produce a stamp");
    const { buffer } = encodeOverlay([]);
    const model = new EditorModel(buffer, GRID);
    const pasted = model.paste(stampPlacements(stamp, [20, 30, 4]));
    expect(pasted).toHaveLength(3);
    expect(model.selection).toEqual(pasted);
    expect(model.actor(pasted[0])?.transform).toEqual({ mode: 1, cell: [20, 30, 4], rotationIndex: 0 });
    expect(model.actor(pasted[2])?.transform).toEqual({ mode: 1, cell: [20, 31, 4], rotationIndex: 2 });
    expect(model.actor(pasted[0])?.color).toEqual([10, 20, 30]);
    expect(model.undo()).toBe(true);
    expect(model.counts().added).toBe(0);
  });

  /**
   * `actorId` names a relationship inside the file the block came from, so a
   * pasted copy gets none -- the same choice duplicating a selection makes.
   */
  it("never carries a relationship id across", () => {
    const stamp = stampFrom([{ ...actor(0, [0, 0, 0]), actorId: 4242 }], [], "", 0);
    expect(stampPlacements(stamp!, [1, 1, 1])[0].actorId).toBe(0);
  });

  it("replaces whatever it lands on rather than stacking with it", () => {
    const { buffer } = encodeOverlay([
      { id: 0, itemId: 63, actorId: 0, color: null, params: [], transform: { mode: 1, cell: [5, 5, 0], rotationIndex: 0 } },
    ]);
    const model = new EditorModel(buffer, GRID);
    const stamp = ell([0, 0, 0]);
    model.paste(stampPlacements(stamp!, [5, 5, 0]));
    expect(model.counts()).toEqual({ added: 3, removed: 1, modified: 0, total: 3 });
    expect(model.actor(0)).toBeNull();
  });

  it("preserves a mode 3 actor's fractional location and integer scale", () => {
    const source: EditorActor = {
      ...actor(0, [7, 8, 3]),
      transform: { mode: 3, location: [745.5, 850.25, 300.75], scale: [2, 7, 255] },
    };
    const stamp = stampFrom([source], [], "整数缩放", 2000);
    if (!stamp) throw new Error("the fixture did not produce a stamp");
    expect(stamp.actors[0].transform).toEqual({
      mode: 3,
      location: [45.5, 50.25, 0.75],
      scale: [2, 7, 255],
    });

    const placement = stampPlacements(stamp, [20, 30, 4])[0];
    expect(placement.transform).toEqual({
      mode: 3,
      location: [2045.5, 3050.25, 400.75],
      scale: [2, 7, 255],
    });
  });
});

describe("keeping a stamp between sessions", () => {
  it("preserves float32 linear RGB through copy, storage, rotation and placement", () => {
    const color: [number, number, number] = [-2, Math.fround(0.1234567), 100];
    const copied = stampFrom([{ ...actor(0, [0, 0, 0]), color }], [], "linear", 0)!;
    const restored = sanitizeStamp(JSON.parse(JSON.stringify(copied)))!;
    expect(restored.actors[0].color).toEqual(color);
    expect(rotateStamp(restored, 1).actors[0].color).toEqual(color);
    expect(stampPlacements(restored, [10, 10, 0])[0].color).toEqual(color);
  });

  it("rejects stored non-finite or overflowing float32 RGB", () => {
    for (const channel of [NaN, Infinity, 3.5e38]) {
      expect(sanitizeStamp({
        actors: [{ itemId: 1, color: [0, channel, 1], transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 } }],
      })).toBeNull();
    }
  });
  it("survives a round trip through storage", () => {
    const stamp = ell([7, 7, 7]);
    const restored = sanitizeStamp(JSON.parse(JSON.stringify(stamp)));
    expect(restored).toEqual(stamp);
  });

  it("restores mode 3 without rotation and clamps its byte scale", () => {
    const restored = sanitizeStamp({
      actors: [{
        itemId: 1,
        color: null,
        transform: { mode: 3, location: [45.5, 50.25, 0.75], scale: [2.9, -4.2, 300.8], rotation: [10, 20, 30] },
      }],
    });
    expect(restored?.actors[0].transform).toEqual({
      mode: 3,
      location: [45.5, 50.25, 0.75],
      scale: [2, 0, 255],
    });
  });

  it("throws out anything it cannot read", () => {
    expect(sanitizeStamp(null)).toBeNull();
    expect(sanitizeStamp({ actors: [] })).toBeNull();
    expect(sanitizeStamp({ actors: [{ itemId: 1 }] })).toBeNull();
    expect(sanitizeStamp({ actors: [{ itemId: -1, transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 } }] })).toBeNull();
  });

  it("does not reconnect a stored path across an invalid middle actor", () => {
    const valid = (cell: Cell) => ({
      itemId: 1,
      color: null,
      transform: { mode: 1 as const, cell, rotationIndex: 0 },
    });
    const restored = sanitizeStamp({
      actors: [
        valid([0, 0, 0]),
        valid([1, 0, 0]),
        { ...valid([2, 0, 0]), itemId: -1 },
        valid([3, 0, 0]),
        valid([4, 0, 0]),
      ],
      links: [{ kind: "group", main: 0, children: [1, 2, 3, 4] }],
    });
    expect(restored?.actors).toHaveLength(4);
    expect(restored?.links).toEqual([{ kind: "group", main: 0, children: [1] }]);
  });

  it("does not impose the old 20,000-actor selection limit", () => {
    const entry = { itemId: 1, color: null, transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 } };
    const restored = sanitizeStamp({ actors: Array.from({ length: 20_001 }, () => entry) });
    expect(restored?.actors).toHaveLength(20_001);
  });

  /**
   * The footprint is derived, so it is recomputed rather than trusted: a stamp
   * whose declared size disagreed with its blocks would draw a paste outline
   * that does not match what lands.
   */
  it("recomputes the footprint rather than believing the stored one", () => {
    const restored = sanitizeStamp({
      actors: [{ itemId: 1, color: null, transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 } }],
      size: [99, 99, 99],
      label: "旧的",
      copiedAt: 5,
    });
    expect(restored?.size).toEqual([1, 1, 1]);
    expect(restored?.label).toBe("旧的");
  });
});
