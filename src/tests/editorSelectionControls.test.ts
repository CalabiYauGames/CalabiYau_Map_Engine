import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DYE_COLOR,
  isDefaultDyeColor,
  type EditorActor,
} from "../editor/actors";
import { EditMenu } from "../ui/editor/EditMenu";
import { SelectionInspector } from "../ui/editor/SelectionInspector";
import { usePaintBlockStore } from "../state/paintBlockStore";
import { applyPaint, solvePaint } from "../tools/imageMap/paintFormula";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function actor(id: number, color: [number, number, number] | null): EditorActor {
  return {
    id,
    itemId: 1,
    actorId: 0,
    color,
    params: [],
    transform: { mode: 1, cell: [id, 0, 0], rotationIndex: 0 },
  };
}

function mountSelection(
  actors: EditorActor[],
  onPaint = vi.fn(),
  onClearSelection = vi.fn(),
  onRotate = vi.fn(),
  onFlip = vi.fn(),
  onMirrorSlopeHorizontal = vi.fn(),
): {
  holder: HTMLElement;
  onPaint: ReturnType<typeof vi.fn>;
  onClearSelection: ReturnType<typeof vi.fn>;
  onRotate: ReturnType<typeof vi.fn>;
  onFlip: ReturnType<typeof vi.fn>;
  onMirrorSlopeHorizontal: ReturnType<typeof vi.fn>;
} {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(SelectionInspector, {
    actors,
    itemFor: () => null,
    transformModeFor: (actor: EditorActor) => actor.itemId === 63 ? 3 : actor.itemId === 7 ? 2 : actor.transform.mode,
    onPaint,
    onMoveTo: vi.fn(),
    onTransform: vi.fn(),
    onMove: vi.fn(),
    onRotate,
    onFlip,
    onMirrorSlopeHorizontal,
    onDuplicate: vi.fn(),
    onCopy: vi.fn(),
    onDelete: vi.fn(),
    onClearSelection,
    onFocus: vi.fn(),
    linkFor: () => null,
    onDisconnect: vi.fn(),
  })));
  return { holder, onPaint, onClearSelection, onRotate, onFlip, onMirrorSlopeHorizontal };
}

function button(holder: HTMLElement, label: string): HTMLButtonElement {
  const found = holder.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`missing button: ${label}`);
  return found;
}

function editMenuProps(
  tool: "place" | "paint" | "erase" | "select",
  overrides: Partial<Parameters<typeof EditMenu>[0]> = {},
): Parameters<typeof EditMenu>[0] {
  return {
    editing: true,
    x: 20,
    y: 20,
    tool,
    itemId: 1,
    color: [3, 5, 8],
    rotationIndex: 0,
    buildX: 0,
    buildZ: 0,
    fillMode: "solid",
    brushSettings: { shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true },
    placeBrushPolicy: "replace",
    brushConstrained: false,
    regionBox: null,
    regionFace: null,
    grid: { x: 16, y: 16, z: 16 },
    selectionCount: 0,
    stamp: null,
    pasting: false,
    onColor: vi.fn(),
    onRotation: vi.fn(),
    onBuildPlaneValue: vi.fn(),
    onFillMode: vi.fn(),
    onBrushSettings: vi.fn(),
    onPlaceBrushPolicy: vi.fn(),
    onRegionBox: vi.fn(),
    onRegionApply: vi.fn(),
    onCopy: vi.fn(),
    onCut: vi.fn(),
    onPaste: vi.fn(),
    onCancelPaste: vi.fn(),
    onRotatePaste: vi.fn(),
    onClearClipboard: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  } as Parameters<typeof EditMenu>[0];
}

function mountEditMenu(
  tool: "place" | "paint" | "erase" | "select",
  overrides: Partial<Parameters<typeof EditMenu>[0]> = {},
) {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(EditMenu, editMenuProps(tool, overrides))));
  return holder;
}

function mountEditMenuRoot(
  tool: "place" | "paint" | "erase" | "select",
  overrides: Partial<Parameters<typeof EditMenu>[0]> = {},
) {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  const render = (next: Partial<Parameters<typeof EditMenu>[0]>): void => {
    act(() => root.render(createElement(EditMenu, editMenuProps(tool, { ...overrides, ...next }))));
  };
  render({});
  return { holder, render };
}

function textButton(holder: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(holder.querySelectorAll("button")).find((candidate) => candidate.textContent === label);
  if (!found) throw new Error(`missing text button: ${label}`);
  return found;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("floating panel placement", () => {
  it("stays within the viewport when content grows without taking focus", () => {
    let resize = (): void => {};
    const disconnect = vi.fn();
    vi.stubGlobal("innerWidth", 800);
    vi.stubGlobal("innerHeight", 600);
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) {
        resize = () => callback([], this as unknown as ResizeObserver);
      }
      observe = vi.fn();
      disconnect = disconnect;
    });
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({ width: 200, height: 100 } as DOMRect);
    const holder = mountEditMenu("paint", { x: 300, y: 300 });
    const menu = holder.querySelector<HTMLElement>(".edit-menu")!;
    expect(menu.style.left).toBe("300px");
    expect(menu.style.top).toBe("300px");
    const input = holder.querySelector<HTMLInputElement>('input[aria-label="线性 R"]')!;
    input.focus();
    bounds.mockReturnValue({ width: 700, height: 500 } as DOMRect);
    act(() => resize());
    expect(menu.style.left).toBe("96px");
    expect(menu.style.top).toBe("96px");
    expect(document.activeElement).toBe(input);
    act(() => roots.pop()?.unmount());
    expect(disconnect).toHaveBeenCalledOnce();
  });
});

describe("default actor dye", () => {
  it("treats white and absent dye as the item's neutral material colour", () => {
    expect(isDefaultDyeColor(DEFAULT_DYE_COLOR)).toBe(true);
    expect(isDefaultDyeColor(null)).toBe(true);
    expect(isDefaultDyeColor([254, 255, 255])).toBe(false);
  });
});

describe("editable selection controls", () => {
  it("edits raw linear RGB without clipping the other channels", () => {
    const { holder, onPaint } = mountSelection([actor(0, [-2, Math.fround(0.1234567), 100])]);
    const input = holder.querySelector<HTMLInputElement>('input[aria-label="线性 R"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    expect(input.value).toBe("-2");
    expect(holder.querySelector<HTMLInputElement>('input[type="color"]')?.value).toBe("#0063ff");
    act(() => {
      setter.call(input, "1e6");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onPaint).toHaveBeenCalledWith([1e6, Math.fround(0.1234567), 100]);
  });

  it("rejects overflow and non-finite linear RGB drafts", () => {
    const { holder, onPaint } = mountSelection([actor(0, [1, 1, 1])]);
    const input = holder.querySelector<HTMLInputElement>('input[aria-label="线性 B"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    for (const value of ["3.5e38", "NaN", "Infinity"]) {
      act(() => {
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(onPaint).not.toHaveBeenCalled();
    }
  });
  it("keeps the plain picker and opens 原色选择 as a native-style popover", () => {
    const onColor = vi.fn();
    const onClose = vi.fn();
    const holder = mountEditMenu("paint", { color: [1, 1, 1], onColor, onClose });
    const native = holder.querySelector<HTMLInputElement>('input[type="color"]#edit-menu-color')!;
    expect(native.value).toBe("#ffffff");
    expect(holder.querySelector(".dye-picker")).toBeNull();
    const toggle = button(holder, "原色选择");
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const popover = holder.querySelector<HTMLElement>('[role="dialog"][aria-label="原色选择"]')!;
    // The 涂装 brush has no one block to solve against, so the pick is the dye.
    expect(popover.querySelector(".color-wheel-note")?.textContent).toContain("直接作为染料");
    const square = popover.querySelector<HTMLElement>(".dye-picker-square")!;
    vi.spyOn(square, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 100, height: 100 } as DOMRect);
    const pointer = (type: string, clientX: number, clientY: number): void => {
      act(() => square.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, clientY, button: 0 })));
    };

    // Top right of the square: full saturation and value of the current hue (red).
    pointer("pointerdown", 100, 0);
    expect(native.value).toBe("#ff0000");
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="颜色十六进制"]')?.value).toBe("#ff0000");
    // Half way down: half value. Still only a preview.
    pointer("pointermove", 100, 50);
    expect(native.value).toBe("#800000");
    expect(Array.from(popover.querySelectorAll<HTMLInputElement>(".dye-picker-field input"), (input) => input.value))
      .toEqual(["128", "0", "0"]);
    expect(onColor).not.toHaveBeenCalled();

    pointer("pointerup", 100, 50);
    expect(onColor).toHaveBeenCalledOnce();
    expect(onColor.mock.calls[0][0][0]).toBeCloseTo(0.2158605, 6);

    // Escape puts the popover away without closing the panel behind it.
    act(() => popover.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(holder.querySelector(".dye-picker")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("moves hue on the bar and cycles the fields through RGB, HSL and HEX", () => {
    const onColor = vi.fn();
    const holder = mountEditMenu("paint", { color: [1, 0, 0], onColor });
    act(() => button(holder, "原色选择").click());
    const popover = holder.querySelector<HTMLElement>(".dye-picker")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    const hue = popover.querySelector<HTMLInputElement>('input[aria-label="色相"]')!;
    act(() => {
      setter.call(hue, "120");
      hue.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(holder.querySelector<HTMLInputElement>('input[type="color"]')?.value).toBe("#00ff00");
    act(() => hue.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowRight", bubbles: true })));
    expect(onColor).toHaveBeenLastCalledWith([0, 1, 0]);

    const fields = () => Array.from(popover.querySelectorAll<HTMLElement>(".dye-picker-field span"), (span) => span.textContent);
    expect(fields()).toEqual(["R", "G", "B"]);
    act(() => button(holder, "切换数值格式").click());
    expect(fields()).toEqual(["H", "S", "L"]);
    act(() => button(holder, "切换数值格式").click());
    expect(fields()).toEqual(["HEX"]);
    const hex = popover.querySelector<HTMLInputElement>('input[aria-label="HEX"]')!;
    act(() => {
      setter.call(hex, "0000ff");
      hex.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => hex.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onColor).toHaveBeenLastCalledWith([0, 0, 1]);

    // A press outside the popover and its button puts it away.
    act(() => document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    expect(holder.querySelector(".dye-picker")).toBeNull();
  });

  it("solves 原色选择 against the block's own colour, past what a plain dye can say", () => {
    usePaintBlockStore.getState().setSurface(1, { base: [128, 128, 128], mask: 1 });
    try {
      const { holder, onPaint } = mountSelection([actor(0, [1, 1, 1])]);
      act(() => button(holder, "原色选择").click());
      const popover = holder.querySelector<HTMLElement>(".dye-picker")!;
      expect(popover.querySelector(".color-wheel-note")?.textContent).toContain("按方块本色反解");
      // Undyed, the grey block reads as its own grey.
      expect(Array.from(popover.querySelectorAll<HTMLInputElement>(".dye-picker-field input"), (input) => input.value))
        .toEqual(["128", "128", "128"]);
      const square = popover.querySelector<HTMLElement>(".dye-picker-square")!;
      vi.spyOn(square, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 100, height: 100 } as DOMRect);
      act(() => square.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 0, clientY: 0, button: 0 })));
      act(() => square.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 0, clientY: 0, button: 0 })));
      // White on a mid-grey block needs a dye of about 1 / 0.2159.
      const surface = usePaintBlockStore.getState().surfaceFor(1);
      const expected = solvePaint(surface, [255, 255, 255]).input;
      expect(onPaint).toHaveBeenCalledOnce();
      expect(onPaint).toHaveBeenCalledWith(expected);
      expect(expected[0]).toBeGreaterThan(4);
      expect(applyPaint(surface, expected).map(Math.round)).toEqual([255, 255, 255]);
    } finally {
      usePaintBlockStore.getState().reset();
    }
  });

  it("takes the eyedropper's colour as how the block should look", async () => {
    usePaintBlockStore.getState().setSurface(1, { base: [128, 128, 128], mask: 1 });
    vi.stubGlobal("EyeDropper", class {
      open() { return Promise.resolve({ sRGBHex: "#ff0000" }); }
    });
    try {
      const { holder, onPaint } = mountSelection([actor(0, [1, 1, 1])]);
      act(() => button(holder, "原色选择").click());
      const dropper = button(holder, "吸管");
      expect(dropper.disabled).toBe(false);
      await act(async () => { dropper.click(); });
      const expected = solvePaint(usePaintBlockStore.getState().surfaceFor(1), [255, 0, 0]).input;
      expect(onPaint).toHaveBeenCalledOnce();
      expect(onPaint).toHaveBeenCalledWith(expected);
    } finally {
      vi.unstubAllGlobals();
      usePaintBlockStore.getState().reset();
    }
  });

  it("disables the eyedropper where the browser has none", () => {
    const holder = mountEditMenu("paint");
    act(() => button(holder, "原色选择").click());
    expect(button(holder, "吸管").disabled).toBe(true);
  });

  it("clears a single selection from a visible button", () => {
    const { holder, onClearSelection } = mountSelection([actor(0, [12, 34, 56])]);

    act(() => button(holder, "取消编辑选择").click());

    expect(onClearSelection).toHaveBeenCalledOnce();
  });

  it("restores the selected actor's neutral dye and disables the no-op", () => {
    const custom = mountSelection([actor(0, [12, 34, 56])]);
    const reset = button(custom.holder, "恢复该方块的默认颜色");
    expect(reset.disabled).toBe(false);

    act(() => reset.click());

    expect(custom.onPaint).toHaveBeenCalledWith([1, 1, 1]);

    const neutral = mountSelection([actor(0, [1, 1, 1])]);
    expect(button(neutral.holder, "恢复该方块的默认颜色").disabled).toBe(true);
  });

  it("restores a mixed multi-selection together", () => {
    const { holder, onPaint } = mountSelection([
      actor(0, [1, 1, 1]),
      actor(1, [8, 16, 32]),
    ]);

    act(() => button(holder, "恢复选中方块的默认颜色").click());

    expect(onPaint).toHaveBeenCalledWith([1, 1, 1]);
  });

  it("advertises the exact uint8 bounds on all mode-3 scale inputs", () => {
    const integerScale: EditorActor = {
      ...actor(0, null),
      itemId: 63,
      transform: { mode: 3, location: [12.5, 25.25, 50.75], scale: [2, 7, 255] },
    };
    const { holder } = mountSelection([integerScale]);

    const inputs = holder.querySelectorAll<HTMLInputElement>('input[type="number"][step="1"][min="0"][max="255"]');
    expect(inputs).toHaveLength(3);
    expect([...inputs].map((input) => input.value)).toEqual(["2", "7", "255"]);
  });

  it("disables quarter turns when any selected record cannot persist yaw", () => {
    const axisAligned: EditorActor = {
      ...actor(1, null),
      itemId: 63,
      transform: { mode: 3, location: [150, 50, 0], scale: [2, 3, 4] },
    };
    const onRotate = vi.fn();
    const { holder } = mountSelection([actor(0, null), axisAligned], vi.fn(), vi.fn(), onRotate);

    const left = button(holder, "向左旋转 90°");
    const right = button(holder, "向右旋转 90°");
    expect(left.disabled).toBe(true);
    expect(right.disabled).toBe(true);

    act(() => {
      left.click();
      right.click();
    });
    expect(onRotate).not.toHaveBeenCalled();
  });

  it("keeps quarter turns available when every selected record persists yaw", () => {
    const free: EditorActor = {
      ...actor(1, null),
      transform: { mode: 2, location: [150, 50, 0], scale: [1, 1, 1], rotation: [0, 0, 0] },
    };
    const onRotate = vi.fn();
    const { holder } = mountSelection([actor(0, null), free], vi.fn(), vi.fn(), onRotate);

    const right = button(holder, "向右旋转 90°");
    expect(right.disabled).toBe(false);
    act(() => right.click());
    expect(onRotate).toHaveBeenCalledWith(1);
  });

  it("uses the native item mode instead of an artificial record mode", () => {
    const artificial: EditorActor = {
      ...actor(0, null),
      itemId: 63,
      transform: { mode: 2, location: [12.5, 25.25, 50.75], scale: [2.9, 7.8, 300], rotation: [10, 45, 20] },
    };
    const { holder } = mountSelection([artificial]);

    expect(holder.textContent).toContain("3（轴对齐 / 整数缩放）");
    expect(button(holder, "向右旋转 90°").disabled).toBe(true);
    const scaleInputs = holder.querySelectorAll<HTMLInputElement>('input[type="number"][step="1"][min="0"][max="255"]');
    expect([...scaleInputs].map((input) => input.value)).toEqual(["2", "7", "255"]);
  });

  it("offers a layout flip for every axis spanned by a mixed selection", () => {
    const axisAligned: EditorActor = {
      ...actor(1, null),
      itemId: 63,
      transform: { mode: 3, location: [350, 450, 500], scale: [2, 3, 4] },
    };
    const onFlip = vi.fn();
    const { holder } = mountSelection([actor(0, null), axisAligned], vi.fn(), vi.fn(), vi.fn(), onFlip);

    const horizontal = button(holder, "左右翻转布局（X 轴）");
    const depth = button(holder, "前后翻转布局（Y 轴）");
    const vertical = button(holder, "上下翻转布局（Z 轴）");
    expect([horizontal.disabled, depth.disabled, vertical.disabled]).toEqual([false, false, false]);

    act(() => {
      horizontal.click();
      depth.click();
      vertical.click();
    });
    expect(onFlip.mock.calls).toEqual([[0], [1], [2]]);
  });

  it("disables layout flips that would leave a single-cell span unchanged", () => {
    const { holder, onFlip } = mountSelection([actor(0, null)]);

    for (const label of ["左右翻转布局（X 轴）", "前后翻转布局（Y 轴）", "上下翻转布局（Z 轴）"]) {
      const flip = button(holder, label);
      expect(flip.disabled).toBe(true);
      act(() => flip.click());
    }
    expect(onFlip).not.toHaveBeenCalled();
  });

  it("enables the horizontal control as an Item 7 slope mirror", () => {
    const slope: EditorActor = {
      ...actor(0, [12, 34, 56]),
      itemId: 7,
      params: [4, 5],
      transform: {
        mode: 2,
        location: [5050, 9950, 1408.1585],
        scale: [1, 1, 3.2666],
        rotation: [0.0932, 351.2779, 92.1474],
      },
    };
    const { holder, onFlip, onMirrorSlopeHorizontal } = mountSelection([slope]);

    const horizontal = button(holder, "水平翻转斜坡（X 轴）");
    expect(horizontal.disabled).toBe(false);
    expect(horizontal.textContent).toContain("水平翻转");
    expect(button(holder, "前后翻转布局（Y 轴）").disabled).toBe(true);
    expect(button(holder, "上下翻转布局（Z 轴）").disabled).toBe(true);

    act(() => horizontal.click());
    expect(onMirrorSlopeHorizontal).toHaveBeenCalledOnce();
    expect(onFlip).not.toHaveBeenCalled();
  });
});

describe("placement colour control", () => {
  it("restores the colour used by newly placed items", () => {
    const holder = document.createElement("div");
    document.body.append(holder);
    const root = createRoot(holder);
    roots.push(root);
    const onColor = vi.fn();
    act(() => root.render(createElement(EditMenu, {
      editing: true,
      x: 20,
      y: 20,
      tool: "place",
      itemId: 1,
      color: [3, 5, 8],
      rotationIndex: 0,
      buildX: 0,
      buildZ: 0,
      fillMode: "solid",
      brushSettings: { shape: "point", dimension: "plane", size: 1, spacingMode: "edge", spacing: 1, continuous: true },
      placeBrushPolicy: "replace",
      brushConstrained: false,
      regionBox: null,
      regionFace: null,
      grid: { x: 16, y: 16, z: 16 },
      selectionCount: 0,
      stamp: null,
      pasting: false,
      onColor,
      onRotation: vi.fn(),
      onBuildPlaneValue: vi.fn(),
      onFillMode: vi.fn(),
      onBrushSettings: vi.fn(),
      onPlaceBrushPolicy: vi.fn(),
      onRegionBox: vi.fn(),
      onRegionApply: vi.fn(),
      onCopy: vi.fn(),
      onCut: vi.fn(),
      onPaste: vi.fn(),
      onCancelPaste: vi.fn(),
      onRotatePaste: vi.fn(),
      onClearClipboard: vi.fn(),
      onClose: vi.fn(),
    })));

    act(() => button(holder, "恢复放置物品的默认颜色").click());

    expect(onColor).toHaveBeenCalledWith([1, 1, 1]);
  });
});

describe("mode-specific context controls", () => {
  it("can replace block clipboard controls with authoring-entity operations", () => {
    const holder = mountEditMenu("erase", {
      details: createElement("div", null, "预制件整体操作"),
      showClipboard: false,
    });
    expect(holder.textContent).toContain("预制件整体操作");
    expect(holder.textContent).not.toContain("剪贴板");
  });

  it("shows placement controls only for placement", () => {
    const holder = mountEditMenu("place");
    expect(holder.textContent).toContain("笔刷");
    expect(holder.textContent).toContain("颜色");
    expect(holder.textContent).toContain("朝向");
    expect(holder.textContent).toContain("建造限位");
    expect(holder.textContent).toContain("X（YZ 面）");
    expect(holder.textContent).toContain("Z（XY 面）");
    expect(holder.textContent).not.toContain("建造轴面");
    expect(holder.textContent).toContain("区域填充");
    expect(holder.textContent).toContain("写入");
  });

  it("shows independently editable X and Z build limits at the same time", () => {
    const onBuildPlaneValue = vi.fn();
    const holder = mountEditMenu("place", {
      buildX: 12,
      buildZ: 70,
      grid: { x: 64, y: 64, z: 128 },
      onBuildPlaneValue,
    });
    const limitGroup = holder.querySelector('[role="group"][aria-labelledby="edit-menu-build-limit-label"]');
    const xRange = holder.querySelector<HTMLInputElement>("#edit-menu-build-x");
    const zRange = holder.querySelector<HTMLInputElement>("#edit-menu-build-z");
    const zNumber = holder.querySelector<HTMLInputElement>('input[aria-label="Z 建造限位"]');
    expect(limitGroup).not.toBeNull();
    expect(limitGroup?.querySelector("button")).toBeNull();
    expect(xRange?.max).toBe("63");
    expect(xRange?.value).toBe("12");
    expect(zRange?.max).toBe("127");
    expect(zRange?.value).toBe("70");
    expect(zNumber?.value).toBe("70");
    if (!xRange || !zNumber) throw new Error("missing build layer controls");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(xRange, "14");
      xRange.dispatchEvent(new Event("input", { bubbles: true }));
      xRange.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onBuildPlaneValue).toHaveBeenCalledWith(0, 14);
    act(() => {
      zNumber.focus();
      setter?.call(zNumber, "80");
      zNumber.dispatchEvent(new Event("input", { bubbles: true }));
      zNumber.dispatchEvent(new Event("change", { bubbles: true }));
      zNumber.blur();
    });
    expect(onBuildPlaneValue).toHaveBeenCalledWith(2, 80);
  });

  it("keeps paint focused on brush and colour", () => {
    const holder = mountEditMenu("paint");
    expect(holder.textContent).toContain("笔刷");
    expect(holder.textContent).toContain("颜色");
    expect(holder.textContent).not.toContain("朝向");
    expect(holder.textContent).not.toContain("建造限位");
    expect(holder.textContent).not.toContain("区域填充");
    expect(holder.textContent).not.toContain("写入");
  });

  it("keeps erase focused on its brush", () => {
    const holder = mountEditMenu("erase");
    expect(holder.textContent).toContain("笔刷");
    expect(holder.textContent).not.toContain("颜色");
    expect(holder.textContent).not.toContain("朝向");
    expect(holder.textContent).not.toContain("建造限位");
    expect(holder.textContent).not.toContain("写入");
  });
});

describe("docked panel", () => {
  it("belongs to the editor column instead of the window", () => {
    const holder = mountEditMenu("erase", { docked: true });
    const menu = holder.querySelector<HTMLElement>(".edit-menu");

    // The surrounding layout owns the frame, so the element takes no position
    // of its own and is not announced as a modal dialog.
    expect(menu?.classList.contains("edit-menu--docked")).toBe(true);
    expect(menu?.getAttribute("role")).toBe("region");
    expect(menu?.style.left).toBe("");
    expect(menu?.style.top).toBe("");
    expect(menu?.textContent).toContain("笔刷");
  });
});

describe("air wall block", () => {
  const regionBox = { min: [2, 2, 1] as [number, number, number], max: [5, 5, 4] as [number, number, number] };

  it("appears in the floating and docked panels only with zero-thickness glass shown and 放置 armed", () => {
    for (const docked of [false, true]) {
      expect(mountEditMenu("place", { docked, regionBox, zeroScaleGlassVisible: true }).textContent).toContain("空气墙");
      expect(mountEditMenu("place", { docked, regionBox, zeroScaleGlassVisible: false }).textContent).not.toContain("空气墙");
      expect(mountEditMenu("place", { docked, regionBox }).textContent).not.toContain("空气墙");
      for (const tool of ["paint", "erase", "select"] as const) {
        const holder = mountEditMenu(tool, { docked, regionBox, zeroScaleGlassVisible: true });
        expect(holder.textContent).toContain("选区");
        expect(holder.textContent).not.toContain("空气墙");
      }
    }
  });

  it("takes a running preview down when the glass is switched off", () => {
    const onAirWallPreview = vi.fn();
    const { holder, render } = mountEditMenuRoot("place", { regionBox, zeroScaleGlassVisible: true, onAirWallPreview });
    act(() => textButton(holder, "预览").click());
    expect(onAirWallPreview).toHaveBeenLastCalledWith(expect.any(Array));
    render({ zeroScaleGlassVisible: false });
    expect(holder.textContent).not.toContain("空气墙");
    expect(onAirWallPreview).toHaveBeenLastCalledWith(null);
  });

  it("does not clear a preview it never started", () => {
    const onAirWallPreview = vi.fn();
    const { render } = mountEditMenuRoot("place", { regionBox, zeroScaleGlassVisible: true, onAirWallPreview });
    render({ zeroScaleGlassVisible: false });
    expect(onAirWallPreview).not.toHaveBeenCalled();
  });
});
