// @vitest-environment jsdom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { LoadedModel } from "../tools/modelVoxel/loadModel";
import type { ModelPlan } from "../tools/modelVoxel/planModel";

const mocks = vi.hoisted(() => ({
  loadModelFiles: vi.fn(),
  sendModelError: null as Error | null,
  clients: [] as { hasModel: boolean; sendModel: ReturnType<typeof vi.fn>; plan: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }[],
}));

vi.mock("../tools/modelVoxel/loadModel", async (importOriginal) => ({
  ...await importOriginal<typeof import("../tools/modelVoxel/loadModel")>(),
  loadModelFiles: mocks.loadModelFiles,
}));

vi.mock("../tools/modelVoxel/planInWorker", () => ({
  ModelVoxelWorkerClient: class {
    hasModel = false;
    readonly sendModel = vi.fn(async () => {
      if (mocks.sendModelError) throw mocks.sendModelError;
      this.hasModel = true;
    });
    readonly plan = vi.fn(() => new Promise(() => undefined));
    readonly terminate = vi.fn(() => { this.hasModel = false; });

    constructor() {
      mocks.clients.push(this);
    }
  },
}));

vi.mock("../ui/tools/VoxelPreview", () => ({
  VoxelPreview: () => null,
}));

import { ModelToBlocksDialog } from "../ui/tools/ModelToBlocksDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function model(name: string): LoadedModel {
  return {
    name,
    geometry: {
      positions: new Float32Array(9),
      uvs: null,
      vertexColors: null,
      materials: null,
      triangleCount: 1,
    },
    materials: [],
    voxels: null,
    upAxis: "y",
    nativeResolution: null,
    triangleCount: 1,
    size: [1, 1, 1],
    textures: 0,
    resources: 1,
    missingResources: [],
  };
}

function plannedModel(): ModelPlan {
  return {
    kind: "model",
    generationMode: "adaptive",
    cellSize: { x: 1, y: 1, z: 1 },
    voxelSize: 1,
    counts: { x: 1, y: 1, z: 1 },
    mins: Float32Array.of(0, 0, 0),
    sizes: Float32Array.of(1, 1, 1),
    positions: Float32Array.of(0.5, 0.5, 0),
    scales: Float32Array.of(1, 1, 1),
    rotations: new Float32Array(3),
    oriented: new Uint8Array(1),
    transformModes: Uint8Array.of(1),
    itemIds: Uint16Array.of(1),
    dyes: Uint8Array.of(255, 255, 255),
    rendered: Uint8Array.of(255, 255, 255),
    compact: Uint8Array.of(1),
    blocks: 1,
    span: { x: 1, y: 1, z: 1 },
    stats: {
      voxels: 1,
      surface: 1,
      interior: 0,
      blocks: 1,
      compact: 1,
      axisAligned: 0,
      scaled: 0,
      bytes: 38,
      shades: 1,
      clipped: 0,
      meanError: 0,
      maxError: 0,
      reachable: [0, 255],
      mix: [{ itemId: 1, count: 1 }],
      degenerate: 0,
    },
  };
}

const PROPS: ComponentProps<typeof ModelToBlocksDialog> = {
  open: true,
  busy: false,
  itemCatalog: null,
  currentMap: null,
  currentMapSize: null,
  currentMapWritable: false,
  blankMapSize: 2,
  onBlankMapSizeChange: vi.fn(),
  onClose: vi.fn(),
  onSubmit: vi.fn(async () => undefined),
};

function mount(overrides: Partial<ComponentProps<typeof ModelToBlocksDialog>> = {}): {
  holder: HTMLElement;
  root: Root;
  render(open: boolean, nextOverrides?: Partial<ComponentProps<typeof ModelToBlocksDialog>>): void;
} {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  const render = (open: boolean, nextOverrides: Partial<ComponentProps<typeof ModelToBlocksDialog>> = overrides): void => {
    act(() => root.render(createElement(ModelToBlocksDialog, { ...PROPS, ...nextOverrides, open })));
  };
  render(true);
  return { holder, root, render };
}

function dispatchChoice(holder: HTMLElement, name: string): void {
  const input = holder.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", {
    configurable: true,
    value: [new File([name], name)],
  });
  act(() => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function choose(holder: HTMLElement, name: string): Promise<void> {
  dispatchChoice(holder, name);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  vi.useRealTimers();
  mocks.loadModelFiles.mockReset();
  mocks.sendModelError = null;
  mocks.clients.splice(0);
  document.body.replaceChildren();
});

describe("model dialog worker ownership", () => {
  it("invalidates a solved plan immediately when the generation mode changes", async () => {
    vi.useFakeTimers();
    mocks.loadModelFiles.mockResolvedValue(model("shape.ply"));
    const onSubmit = vi.fn(async () => undefined);
    const mounted = mount({ onSubmit });

    await choose(mounted.holder, "shape.ply");
    mocks.clients[0].plan.mockResolvedValueOnce(plannedModel());
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
      await Promise.resolve();
    });
    const run = [...mounted.holder.querySelectorAll<HTMLButtonElement>(".dialog-footer button")]
      .find((button) => !button.disabled);
    expect(run).toBeDefined();

    const adaptive = mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="adaptive"]')!;
    act(() => adaptive.click());
    expect([...mounted.holder.querySelectorAll<HTMLButtonElement>(".dialog-footer button")]
      .every((button) => button.disabled)).toBe(true);
    run?.click();
    expect(onSubmit).not.toHaveBeenCalled();

    act(() => mounted.root.unmount());
  });

  it("switches between adaptive, classic voxel, and full-size generation", async () => {
    vi.useFakeTimers();
    mocks.loadModelFiles.mockResolvedValue(model("shape.ply"));
    const itemCatalog = {
      byId: new Map([
        [1, { id: 1, name: "结构块", transformMode: 1 }],
        [7, { id: 7, name: "斜板", transformMode: 2 }],
      ]),
      paintableItemIds: [1, 7],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog });

    await choose(mounted.holder, "shape.ply");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan).toHaveBeenCalledOnce();
    expect(mocks.clients[0].plan.mock.calls[0][0]).toMatchObject({
      generationMode: "voxel",
      plateCandidate: undefined,
    });

    expect(mounted.holder.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("模型转像素方块");
    const adaptive = mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="adaptive"]')!;
    const classic = mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="voxel"]')!;
    const fullSize = mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="full-size"]')!;
    const merge = mounted.holder.querySelector<HTMLInputElement>('input[id$="-merge"]')!;
    const maxSpan = mounted.holder.querySelector<HTMLInputElement>('input[id$="-span"]')!;
    expect(adaptive.textContent).toBe("自适应塑形(待完善)");
    expect(adaptive.getAttribute("aria-checked")).toBe("false");
    expect(classic.textContent).toBe("经典体素");
    expect(classic.getAttribute("aria-checked")).toBe("true");
    expect(fullSize.textContent).toBe("全尺寸模式");
    expect(fullSize.getAttribute("aria-checked")).toBe("false");
    expect(fullSize.disabled).toBe(false);
    expect(merge).toMatchObject({ checked: true, disabled: false });
    expect(maxSpan.disabled).toBe(false);
    expect(mounted.holder.textContent).toContain("只按轴对齐体素生成，保留经典的阶梯轮廓。");
    act(() => merge.click());
    expect(merge.checked).toBe(false);
    expect(maxSpan.disabled).toBe(true);
    act(() => merge.click());
    expect(merge.checked).toBe(true);
    act(() => adaptive.click());
    expect(adaptive.getAttribute("aria-checked")).toBe("true");
    expect(classic.getAttribute("aria-checked")).toBe("false");
    expect(mounted.holder.textContent).toContain("先生成完整的轴对齐体素主体；普通方块与斜坡可共同参与选色，再由 Item 7 原子替换收益合格的规则斜面与安全平滑面。");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan).toHaveBeenCalledTimes(2);
    expect(mocks.clients[0].plan.mock.calls[1][0]).toMatchObject({
      generationMode: "adaptive",
      plateCandidate: { itemId: 7 },
    });

    act(() => merge.click());
    expect(merge.checked).toBe(false);
    expect(maxSpan.disabled).toBe(false);
    act(() => fullSize.click());
    expect(adaptive.getAttribute("aria-checked")).toBe("false");
    expect(classic.getAttribute("aria-checked")).toBe("false");
    expect(fullSize.getAttribute("aria-checked")).toBe("true");
    expect(merge).toMatchObject({ checked: true, disabled: true });
    expect(maxSpan.disabled).toBe(false);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(maxSpan, "3");
      maxSpan.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(Number(maxSpan.value)).toBe(3);
    expect(mounted.holder.textContent).toContain("先用旋转后的 Item 7 拟合收益合格的斜面；其余体素仍使用 Item 7，并按同色区域与最大跨度拉伸合并，支持非整格尺寸。");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan).toHaveBeenCalledTimes(3);
    expect(mocks.clients[0].plan.mock.calls[2][0]).toMatchObject({
      generationMode: "full-size",
      plateCandidate: { itemId: 7 },
      palette: [{ itemId: 7 }],
      merge: true,
      maxSpan: 3,
    });
    const aspect = mounted.holder.querySelector<HTMLInputElement>('input[id$="-aspect"]')!;
    const sizeX = mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 X"]')!;
    const sizeY = mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 Y"]')!;
    const sizeZ = mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 Z"]')!;
    expect(aspect.disabled).toBe(false);
    act(() => {
      aspect.click();
    });
    expect(aspect.checked).toBe(false);
    const originalY = Number(sizeY.value);
    const originalZ = Number(sizeZ.value);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(sizeX, "0.75");
      sizeX.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(Number(sizeX.value)).toBe(0.75);
    expect(Number(sizeY.value)).toBe(originalY);
    expect(Number(sizeZ.value)).toBe(originalZ);
    act(() => classic.click());
    expect(aspect.checked).toBe(true);
    expect(aspect.disabled).toBe(true);
    expect(merge).toMatchObject({ checked: false, disabled: false });
    expect(maxSpan.disabled).toBe(true);
    expect(Number(sizeX.value)).toBe(Number(sizeY.value));
    expect(Number(sizeY.value)).toBe(Number(sizeZ.value));
    act(() => mounted.root.unmount());
  });

  it("offers Item 7 as a single block and auto-pick candidate while keeping surface shaping active", async () => {
    vi.useFakeTimers();
    const loaded = model("asymmetric.ply");
    loaded.size = [2, 3, 5];
    mocks.loadModelFiles.mockResolvedValue(loaded);
    const itemCatalog = {
      byId: new Map([
        [1, { id: 1, name: "结构块", transformMode: 1 }],
        [7, { id: 7, name: "斜坡", transformMode: 2 }],
      ]),
      paintableItemIds: [1, 7],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog });
    act(() => mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="adaptive"]')!.click());
    const block = mounted.holder.querySelector<HTMLSelectElement>('select[id$="-item"]')!;
    expect([...block.options].map((option) => Number(option.value))).toEqual([1, 7]);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(block, "7");
      block.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await choose(mounted.holder, "asymmetric.ply");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan.mock.calls[0][0]).toMatchObject({
      orientation: { pitchTurns: 0, yawTurns: 0 },
      targetSize: { x: expect.any(Number), y: expect.any(Number), z: expect.any(Number) },
      enhanceAdaptiveSurfaces: true,
      palette: [{ itemId: 7, transformMode: 2 }],
      plateCandidate: { itemId: 7, transformMode: 2 },
    });
    expect(mocks.clients[0].plan.mock.calls[0][0]).not.toHaveProperty("autoSelectBlocks");

    const pitch = mounted.holder.querySelector<HTMLSelectElement>('select[id$="-pitch"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(pitch, "1");
      pitch.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan.mock.calls[1][0]).toMatchObject({
      orientation: { pitchTurns: 1 },
    });

    const auto = mounted.holder.querySelector<HTMLInputElement>('input[id$="-auto"]')!;
    act(() => auto.click());
    const rampCandidate = mounted.holder.querySelector<HTMLInputElement>('input[aria-label="把 斜坡 加入候选"]')!;
    expect(rampCandidate.checked).toBe(false);
    act(() => rampCandidate.click());
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan.mock.calls[2][0]).toMatchObject({
      generationMode: "adaptive",
      enhanceAdaptiveSurfaces: true,
      palette: expect.arrayContaining([expect.objectContaining({ itemId: 1, transformMode: 1 })]),
      plateCandidate: { itemId: 7, transformMode: 2 },
    });
    expect(mocks.clients[0].plan.mock.calls[2][0].palette).toEqual(expect.arrayContaining([
      expect.objectContaining({ itemId: 1, transformMode: 1 }),
      expect.objectContaining({ itemId: 7, transformMode: 2 }),
    ]));

    const smooth = mounted.holder.querySelector<HTMLInputElement>('input[id$="-smooth"]')!;
    expect(smooth.checked).toBe(true);
    act(() => smooth.click());
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan.mock.calls[3][0]).toMatchObject({
      generationMode: "adaptive",
      enhanceAdaptiveSurfaces: false,
      palette: expect.arrayContaining([expect.objectContaining({ itemId: 7, transformMode: 2 })]),
    });
    expect(mounted.holder.textContent).toContain("塑形资格独立于它是否也被选入普通方块或自动选色候选");
    act(() => mounted.root.unmount());
  });

  it("falls back to the selected block when the automatic candidate pool becomes empty", async () => {
    vi.useFakeTimers();
    mocks.loadModelFiles.mockResolvedValue(model("empty-pool.ply"));
    const itemCatalog = {
      byId: new Map([
        [1, { id: 1, name: "结构块", transformMode: 1 }],
        [7, { id: 7, name: "斜坡", transformMode: 2 }],
      ]),
      paintableItemIds: [1, 7],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog });

    await choose(mounted.holder, "empty-pool.ply");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    const auto = mounted.holder.querySelector<HTMLInputElement>('input[id$="-auto"]')!;
    act(() => auto.click());
    const candidate = mounted.holder.querySelector<HTMLInputElement>('input[aria-label="把 结构块 加入候选"]')!;
    expect(candidate.checked).toBe(true);

    act(() => candidate.click());
    expect(auto.checked).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    const fallbackRequest = mocks.clients[0].plan.mock.calls.at(-1)![0];
    expect(fallbackRequest.palette).toEqual([expect.objectContaining({ itemId: 1, transformMode: 1 })]);

    act(() => auto.click());
    expect(auto.checked).toBe(true);
    expect(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="把 结构块 加入候选"]')?.checked).toBe(true);
    act(() => mounted.root.unmount());
  });

  it("clamps independent sizes and origin when the available map room shrinks", async () => {
    const itemCatalog = {
      byId: new Map([[7, { id: 7, name: "斜坡", transformMode: 2 }]]),
      paintableItemIds: [7],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog, blankMapSize: 2 });
    act(() => mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="full-size"]')!.click());
    act(() => mounted.holder.querySelector<HTMLInputElement>('input[id$="-aspect"]')!.click());

    const setNumber = (label: string, value: number): void => {
      const input = mounted.holder.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, String(value));
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    setNumber("成品尺寸 X", 120);
    setNumber("成品尺寸 Y", 100);
    setNumber("成品尺寸 Z", 100);

    mounted.render(true, { itemCatalog, blankMapSize: 0 });
    await act(async () => { await Promise.resolve(); });
    expect(Number(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 X"]')!.value)).toBe(64);
    expect(Number(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 Y"]')!.value)).toBe(64);
    expect(Number(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 Z"]')!.value)).toBe(100);

    setNumber("起点 X", 999);
    await act(async () => { await Promise.resolve(); });
    expect(Number(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="起点 X"]')!.value)).toBe(63);
    expect(Number(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 X"]')!.value)).toBe(1);
    act(() => mounted.root.unmount());
  });

  it("disables exact one-cell voxels when the oriented model exceeds the available map room", async () => {
    vi.useFakeTimers();
    const loaded = model("too-wide.ply");
    loaded.size = [1000, 1, 1];
    mocks.loadModelFiles.mockResolvedValue(loaded);
    const mounted = mount({ blankMapSize: 0 });

    await choose(mounted.holder, "too-wide.ply");
    const unitVoxel = [...mounted.holder.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent === "每体素 1 格")!;
    expect(unitVoxel.disabled).toBe(true);
    expect(unitVoxel.title).toBe("当前地图空间无法容纳每体素一格的成品");
    expect(mounted.holder.textContent).toContain("每体素 1 格需要成品尺寸 48000 × 48 × 48 格");
    expect(mounted.holder.textContent).toContain("当前起点与地图只剩 64 × 64 × 128 格");

    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan).toHaveBeenCalledOnce();
    const request = mocks.clients[0].plan.mock.calls[0][0];
    expect(request).toMatchObject({
      targetSize: { x: 64, y: 0.064, z: 0.064 },
      grid: { x: 64, y: 64, z: 128 },
    });
    expect(Number(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 X"]')!.value)).toBe(64);
    expect(Number(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 Y"]')!.value)).toBe(0.064);
    expect(Number(mounted.holder.querySelector<HTMLInputElement>('input[aria-label="成品尺寸 Z"]')!.value)).toBe(0.064);
    expect(request.targetSize.x).toBeLessThanOrEqual(request.grid.x);
    expect(request.targetSize.y).toBeLessThanOrEqual(request.grid.y);
    expect(request.targetSize.z).toBeLessThanOrEqual(request.grid.z);

    act(() => unitVoxel.click());
    expect(mocks.clients[0].plan).toHaveBeenCalledOnce();
    act(() => mounted.root.unmount());
  });

  it("keeps an oversized mode-3 model inside the map when no integer voxel scale fits", async () => {
    vi.useFakeTimers();
    const loaded = model("mode3-too-wide.ply");
    loaded.size = [1000, 1, 1];
    mocks.loadModelFiles.mockResolvedValue(loaded);
    const itemCatalog = {
      byId: new Map([[63, { id: 63, name: "玻璃块", transformMode: 3 }]]),
      paintableItemIds: [63],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog, blankMapSize: 0 });
    const item = mounted.holder.querySelector<HTMLSelectElement>('select[id$="-item"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(item, "63");
      item.dispatchEvent(new Event("change", { bubbles: true }));
    });

    await choose(mounted.holder, "mode3-too-wide.ply");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });

    const request = mocks.clients[0].plan.mock.calls[0][0];
    expect(request.palette).toEqual([expect.objectContaining({ itemId: 63, transformMode: 3 })]);
    expect(request.targetSize).toEqual({ x: 64, y: 0.064, z: 0.064 });
    expect(request.targetSize.x).toBeLessThanOrEqual(request.grid.x);
    expect(request.targetSize.y).toBeLessThanOrEqual(request.grid.y);
    expect(request.targetSize.z).toBeLessThanOrEqual(request.grid.z);
    act(() => mounted.root.unmount());
  });

  it("keeps full-size mode available from the verified built-in Item 7 capability without a catalog", () => {
    const mounted = mount();
    const options = [...mounted.holder.querySelectorAll<HTMLOptionElement>('select[id$="-item"] option')];
    expect(options.map((option) => Number(option.value))).toEqual([1, 4, 29, 63, 121, 2, 7, 37, 45]);
    expect(options.find((option) => option.value === "7")?.textContent).toContain("斜坡");
    const fullSize = mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="full-size"]')!;
    expect(fullSize.disabled).toBe(false);
    expect(fullSize.getAttribute("aria-disabled")).toBe("false");
    act(() => fullSize.click());
    expect(fullSize.getAttribute("aria-checked")).toBe("true");
    act(() => mounted.root.unmount());
  });

  it("rejects built-in model items missing from a loaded catalog", async () => {
    vi.useFakeTimers();
    mocks.loadModelFiles.mockResolvedValue(model("missing-items.ply"));
    const itemCatalog = {
      byId: new Map(),
      paintableItemIds: [],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog });

    const fullSize = mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="full-size"]')!;
    expect(fullSize.disabled).toBe(true);
    expect(mounted.holder.querySelector<HTMLSelectElement>('select[id$="-item"]')!).toMatchObject({
      disabled: true,
      value: "",
    });
    expect(mounted.holder.querySelector<HTMLInputElement>('input[id$="-auto"]')!).toMatchObject({
      checked: false,
      disabled: true,
    });
    expect(mounted.holder.textContent).toContain("没有目录确认可用的模型方块");

    await choose(mounted.holder, "missing-items.ply");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });

    expect(mocks.clients[0].plan.mock.calls[0][0]).toMatchObject({
      palette: [],
      plateCandidate: undefined,
    });
    act(() => mounted.root.unmount());
  });

  it("uses a catalog-confirmed Item 7 for both baseline selection and shaping", async () => {
    vi.useFakeTimers();
    mocks.loadModelFiles.mockResolvedValue(model("partial-catalog.ply"));
    const ordinaryCatalog = {
      byId: new Map([[1, { id: 1, name: "结构块", transformMode: 1 }]]),
      paintableItemIds: [1],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog: ordinaryCatalog });

    expect(mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="full-size"]')!.disabled).toBe(true);
    expect([...mounted.holder.querySelectorAll<HTMLOptionElement>('select[id$="-item"] option')]
      .map((option) => Number(option.value))).toEqual([1]);

    const plateCatalog = {
      ...ordinaryCatalog,
      byId: new Map([[7, { id: 7, name: "斜板", transformMode: 2 }]]),
      paintableItemIds: [7],
    } as unknown as ItemLookup;
    mounted.render(true, { itemCatalog: plateCatalog });
    expect(mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="full-size"]')!.disabled).toBe(false);
    expect(mounted.holder.querySelector<HTMLSelectElement>('select[id$="-item"]')!).toMatchObject({
      disabled: false,
      value: "7",
    });
    act(() => mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="adaptive"]')!.click());

    await choose(mounted.holder, "partial-catalog.ply");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan.mock.calls[0][0]).toMatchObject({
      palette: [{ itemId: 7, transformMode: 2 }],
      plateCandidate: { itemId: 7, transformMode: 2 },
    });
    act(() => mounted.root.unmount());
  });

  it("does not use a catalog item that is not colourable", async () => {
    vi.useFakeTimers();
    mocks.loadModelFiles.mockResolvedValue(model("not-colourable.ply"));
    const itemCatalog = {
      byId: new Map([[1, { id: 1, name: "结构块", transformMode: 1 }]]),
      paintableItemIds: [],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog });

    await choose(mounted.holder, "not-colourable.ply");
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
    });
    expect(mocks.clients[0].plan.mock.calls[0][0]).toMatchObject({ palette: [] });
    expect(mounted.holder.querySelector<HTMLSelectElement>('select[id$="-item"]')!.disabled).toBe(true);
    act(() => mounted.root.unmount());
  });

  it("reports the actual classic fallback while adaptive generation remains selected", async () => {
    vi.useFakeTimers();
    mocks.loadModelFiles.mockResolvedValue(model("fallback.ply"));
    const itemCatalog = {
      byId: new Map([
        [1, { id: 1, name: "结构块", transformMode: 1 }],
        [7, { id: 7, name: "斜板", transformMode: 1 }],
      ]),
      paintableItemIds: [1, 7],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog });
    act(() => mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="adaptive"]')!.click());

    await choose(mounted.holder, "fallback.ply");
    mocks.clients[0].plan.mockResolvedValueOnce({ ...plannedModel(), generationMode: "voxel" });
    await act(async () => {
      vi.advanceTimersByTime(180);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mocks.clients[0].plan.mock.calls[0][0]).toMatchObject({
      generationMode: "adaptive",
      plateCandidate: undefined,
    });
    expect(mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="adaptive"]')?.getAttribute("aria-checked")).toBe("true");
    expect(mounted.holder.textContent).toContain("Item 7 塑形能力不可用，完整体素主体将按经典体素生成。");
    const actualGeneration = [...mounted.holder.querySelectorAll<HTMLElement>(".tool-stats > div")]
      .find((row) => row.querySelector("dt")?.textContent === "实际生成");
    expect(actualGeneration?.querySelector("dd")?.textContent).toBe("经典体素");

    act(() => mounted.root.unmount());
  });

  it("leaves full-size mode when Item 7 loses native mode-2 support", () => {
    const supportedCatalog = {
      byId: new Map([[7, { id: 7, name: "斜板", transformMode: 2 }]]),
      paintableItemIds: [7],
      itemParams: {},
      attributeById: new Map(),
    } as unknown as ItemLookup;
    const unsupportedCatalog = {
      ...supportedCatalog,
      byId: new Map([[7, { id: 7, name: "斜板", transformMode: 1 }]]),
    } as unknown as ItemLookup;
    const mounted = mount({ itemCatalog: supportedCatalog });
    const fullSize = mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="full-size"]')!;

    act(() => fullSize.click());
    expect(fullSize.getAttribute("aria-checked")).toBe("true");
    mounted.render(true, { itemCatalog: unsupportedCatalog });

    const classic = mounted.holder.querySelector<HTMLButtonElement>('[data-generation-mode="voxel"]')!;
    expect(classic.getAttribute("aria-checked")).toBe("true");
    expect(fullSize.getAttribute("aria-checked")).toBe("false");
    expect(fullSize.disabled).toBe(true);
    act(() => mounted.root.unmount());
  });

  it("terminates the old session when replacing a file, closing, and unmounting", async () => {
    mocks.loadModelFiles.mockImplementation(async (files: File[]) => model(files[0].name));
    const mounted = mount();

    await choose(mounted.holder, "first.ply");
    expect(mocks.clients).toHaveLength(1);
    await choose(mounted.holder, "second.ply");
    expect(mocks.clients).toHaveLength(2);
    expect(mocks.clients[0].terminate).toHaveBeenCalledOnce();

    mounted.render(false);
    expect(mocks.clients[1].terminate).toHaveBeenCalledOnce();
    act(() => mounted.root.unmount());
    expect(mocks.clients[1].terminate).toHaveBeenCalledOnce();
  });

  it("does not create a worker when parsing finishes after the dialog closes", async () => {
    let finish!: (value: LoadedModel) => void;
    mocks.loadModelFiles.mockImplementation(() => new Promise<LoadedModel>((resolve) => { finish = resolve; }));
    const mounted = mount();
    dispatchChoice(mounted.holder, "late.ply");
    mounted.render(false);

    await act(async () => {
      finish(model("late.ply"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.clients).toHaveLength(0);
    act(() => mounted.root.unmount());
  });

  it("does not publish transferred model metadata when worker setup fails", async () => {
    mocks.loadModelFiles.mockResolvedValue(model("broken.ply"));
    mocks.sendModelError = new Error("worker rejected source");
    const mounted = mount();

    await choose(mounted.holder, "broken.ply");
    expect(mocks.clients).toHaveLength(1);
    expect(mocks.clients[0].terminate).toHaveBeenCalledOnce();
    expect(mounted.holder.textContent).toContain("尚未选择");
    expect(mounted.holder.textContent).not.toContain("broken.ply（");
    expect(mounted.holder.textContent).toContain("worker rejected source");
    act(() => mounted.root.unmount());
  });
});
