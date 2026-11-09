import { describe, expect, it } from "vitest";
import type { ActorBatch } from "../data/compileInWorker";
import type { PixelData } from "../tools/textToModel/textToRects";
import type { PaintCandidate } from "../tools/imageMap/paintFormula";
import { PLATE_ITEM_ID } from "../tools/imageMap/plate";
import { placeTextModel, type TextPlacementRequest } from "../tools/textToModel/placeTextModel";

// 中文：斜板文字摆放的几何与颜色回归测试。

const GRID = { x: 128, y: 128, z: 128 };
const PLATE: PaintCandidate = {
  itemId: PLATE_ITEM_ID,
  surface: { base: [255, 255, 255], mask: 1 },
};

function request(overrides: Partial<TextPlacementRequest> = {}): TextPlacementRequest {
  return {
    pixelData: {
      data: [{ x1: 0, y1: 0, x2: 4, y2: 2 }],
      width: 4,
      height: 2,
    },
    mode: "plate",
    size: { width: 8, height: 4 },
    orientation: "wall-xz",
    origin: { x: 10, y: 20, z: 30 },
    depth: 1,
    flipHorizontal: false,
    palette: [PLATE],
    color: [255, 255, 255],
    mapping: "clip",
    grid: GRID,
    ...overrides,
  };
}

function plates(plan: ReturnType<typeof placeTextModel>): Extract<ActorBatch, { kind: "plates" }>[] {
  const batches = Array.isArray(plan.batch) ? plan.batch : [plan.batch];
  return batches.map((batch) => {
    if (batch.kind !== "plates") throw new Error(`expected a plate batch, got ${batch.kind}`);
    return batch;
  });
}

function blockBatch(plan: ReturnType<typeof placeTextModel>): Extract<ActorBatch, { kind: "blocks" }> {
  if (Array.isArray(plan.batch) || plan.batch.kind !== "blocks") {
    throw new Error("expected a single block batch");
  }
  return plan.batch;
}

describe("placeTextModel in plate mode", () => {
  it("places a merged rectangle at the anchor in centimetres", () => {
    const plan = placeTextModel(request());
    const [batch] = plates(plan);

    // 4x2 pixel canvas over an 8x4 cell area: 2 m per pixel, centre at (4, 2).
    expect([...batch.positions]).toEqual([1400, 2100, 3200]);
    expect([...batch.scale]).toEqual([4, 8, 4]);
    expect([...batch.rotation]).toEqual([0, 90, 0]);
    expect([...batch.itemIds]).toEqual([PLATE_ITEM_ID]);
    expect(plan.blocks).toBe(1);
    expect(plan.span).toEqual({ x: 8, y: 1, z: 4 });
  });

  it("mirrors columns when flipHorizontal is set", () => {
    const pixelData: PixelData = {
      data: [{ x1: 0, y1: 0, x2: 2, y2: 2 }],
      width: 4,
      height: 2,
    };
    const normal = placeTextModel(request({ pixelData }));
    const flipped = placeTextModel(request({ pixelData, flipHorizontal: true }));

    expect([...plates(normal)[0].positions]).toEqual([1200, 2100, 3200]);
    expect([...plates(flipped)[0].positions]).toEqual([1600, 2100, 3200]);
  });

  it("scales each merged rectangle to its own pixel extent", () => {
    const pixelData: PixelData = {
      data: [
        { x1: 0, y1: 0, x2: 2, y2: 2 },
        { x1: 2, y1: 0, x2: 4, y2: 1 },
      ],
      width: 4,
      height: 2,
    };
    const plan = placeTextModel(request({ pixelData }));
    const batches = plates(plan);

    expect(plan.blocks).toBe(2);
    expect(batches).toHaveLength(2);
    expect([...batches[0].scale]).toEqual([4, 4, 4]);
    expect([...batches[0].positions]).toEqual([1200, 2100, 3200]);
    expect([...batches[1].scale]).toEqual([4, 4, 2]);
    expect([...batches[1].positions]).toEqual([1600, 2100, 3300]);
  });

  it("uses the floor orientation's width and height axes", () => {
    const plan = placeTextModel(request({ orientation: "floor-xy" }));
    const [batch] = plates(plan);

    // Flat: columns along X, rows along Y, thickness upwards on Z.
    expect([...batch.positions]).toEqual([1400, 2200, 3100]);
    expect([...batch.scale]).toEqual([4, 4, 8]);
    expect([...batch.rotation]).toEqual([90, 0, 0]);
    expect(plan.span).toEqual({ x: 8, y: 4, z: 1 });
  });

  it("uses the wall-yz orientation's width axis", () => {
    const plan = placeTextModel(request({ orientation: "wall-yz" }));
    const [batch] = plates(plan);

    expect([...batch.positions]).toEqual([1100, 2400, 3200]);
    expect([...batch.scale]).toEqual([4, 8, 4]);
    expect([...batch.rotation]).toEqual([0, 0, 0]);
    expect(plan.span).toEqual({ x: 1, y: 8, z: 4 });
  });

  it("solves the dye instead of writing white", () => {
    const plan = placeTextModel(request({ color: [255, 0, 0] }));
    const [batch] = plates(plan);

    expect(batch.colors[0]).toBeCloseTo(1);
    expect(batch.colors[1]).toBeCloseTo(0);
    expect(batch.colors[2]).toBeCloseTo(0);
    expect(plan.meanError).toBeCloseTo(0);
  });

  it("builds a preview from the solved colour", () => {
    const plan = placeTextModel(request({ color: [255, 0, 0] }));

    expect(plan.previewWidth).toBe(4);
    expect(plan.previewHeight).toBe(2);
    expect(plan.preview).toHaveLength(4 * 2 * 4);
    expect([...plan.preview!.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
    expect([...plan.preview!.subarray(4 * 2 * 4 - 4)]).toEqual([255, 0, 0, 255]);
  });

  it("rejects text that does not fit the map", () => {
    expect(() => placeTextModel(request({ origin: { x: 125, y: 20, z: 30 } })))
      .toThrow(/超出地图边界/);
  });

  it("returns an empty plan for an empty canvas", () => {
    const plan = placeTextModel(request({
      pixelData: { data: [], width: 4, height: 2 },
    }));

    expect(plan.blocks).toBe(0);
    expect(plan.batch).toEqual([]);
  });
});

describe("placeTextModel in block mode", () => {
  it("places one block per opaque pixel on the grid", () => {
    const plan = placeTextModel(request({ mode: "block" }));
    const batch = blockBatch(plan);

    // 4x2 canvas: row 0 is the top row and lands at z=31, row 1 at z=30.
    expect(plan.blocks).toBe(8);
    expect(plan.span).toEqual({ x: 4, y: 1, z: 2 });
    expect(batch.rotation).toBe(0);
    expect([...batch.cells]).toEqual([
      10, 20, 31, 11, 20, 31, 12, 20, 31, 13, 20, 31,
      10, 20, 30, 11, 20, 30, 12, 20, 30, 13, 20, 30,
    ]);
  });

  it("stacks depth layers along the normal", () => {
    const plan = placeTextModel(request({
      mode: "block",
      depth: 2,
      pixelData: { data: [{ x1: 0, y1: 0, x2: 1, y2: 1 }], width: 4, height: 2 },
    }));
    const batch = blockBatch(plan);

    expect(plan.blocks).toBe(2);
    expect(plan.span).toEqual({ x: 4, y: 2, z: 2 });
    expect([...batch.cells]).toEqual([10, 20, 31, 10, 21, 31]);
  });

  it("mirrors columns when flipHorizontal is set", () => {
    const pixelData: PixelData = {
      data: [{ x1: 0, y1: 0, x2: 1, y2: 1 }],
      width: 4,
      height: 2,
    };
    const normal = placeTextModel(request({ mode: "block", pixelData }));
    const flipped = placeTextModel(request({ mode: "block", pixelData, flipHorizontal: true }));

    expect([...blockBatch(normal).cells]).toEqual([10, 20, 31]);
    expect([...blockBatch(flipped).cells]).toEqual([13, 20, 31]);
  });

  it("uses the floor orientation's axes", () => {
    const plan = placeTextModel(request({ mode: "block", orientation: "floor-xy" }));
    const batch = blockBatch(plan);

    expect(plan.span).toEqual({ x: 4, y: 2, z: 1 });
    expect([...batch.cells.slice(0, 3)]).toEqual([10, 21, 30]);
  });

  it("uses the wall-yz orientation's axes", () => {
    const plan = placeTextModel(request({ mode: "block", orientation: "wall-yz" }));
    const batch = blockBatch(plan);

    expect(plan.span).toEqual({ x: 1, y: 4, z: 2 });
    expect([...batch.cells.slice(0, 3)]).toEqual([10, 20, 31]);
  });

  it("solves the dye and item from the palette", () => {
    const custom: PaintCandidate = {
      itemId: 42,
      surface: { base: [255, 255, 255], mask: 1 },
    };
    const plan = placeTextModel(request({
      mode: "block",
      palette: [custom],
      color: [255, 0, 0],
    }));
    const batch = blockBatch(plan);

    expect(batch.colors[0]).toBeCloseTo(1);
    expect(batch.colors[1]).toBeCloseTo(0);
    expect(batch.colors[2]).toBeCloseTo(0);
    expect([...new Set(batch.itemIds)]).toEqual([42]);
    expect(plan.mix).toEqual([{ itemId: 42, count: plan.blocks }]);
  });

  it("requires an integer origin and integer depth", () => {
    expect(() => placeTextModel(request({ mode: "block", origin: { x: 10.5, y: 20, z: 30 } })))
      .toThrow(/整数/);
    expect(() => placeTextModel(request({ mode: "block", depth: 1.5 })))
      .toThrow(/整数/);
  });

  it("rejects text that does not fit the map", () => {
    expect(() => placeTextModel(request({ mode: "block", origin: { x: 125, y: 20, z: 30 } })))
      .toThrow(/超出地图边界/);
  });

  it("returns an empty plan for an empty canvas", () => {
    const plan = placeTextModel(request({
      mode: "block",
      pixelData: { data: [], width: 4, height: 2 },
    }));

    expect(plan.blocks).toBe(0);
    expect(plan.batch).toEqual([]);
  });
});
