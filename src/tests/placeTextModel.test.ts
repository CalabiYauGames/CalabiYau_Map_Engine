import { describe, expect, it } from "vitest";
import type { ActorBatch } from "../data/compileInWorker";
import type { PixelData } from "../tools/textToModel/computeText";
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

  it("keeps the block mode unimplemented for now", () => {
    expect(() => placeTextModel(request({ mode: "block" }))).toThrow(/尚未实现/);
  });
});
