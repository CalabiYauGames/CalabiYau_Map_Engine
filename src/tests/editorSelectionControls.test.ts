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

function mountEditMenu(
  tool: "place" | "paint" | "erase",
  overrides: Partial<Parameters<typeof EditMenu>[0]> = {},
) {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(EditMenu, {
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
  })));
  return holder;
}

function textButton(holder: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(holder.querySelectorAll("button")).find((candidate) => candidate.textContent === label);
  if (!found) throw new Error(`missing text button: ${label}`);
  return found;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("default actor dye", () => {
  it("treats white and absent dye as the item's neutral material colour", () => {
    expect(isDefaultDyeColor(DEFAULT_DYE_COLOR)).toBe(true);
    expect(isDefaultDyeColor(null)).toBe(true);
    expect(isDefaultDyeColor([254, 255, 255])).toBe(false);
  });
});

describe("editable selection controls", () => {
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

    expect(custom.onPaint).toHaveBeenCalledWith([255, 255, 255]);

    const neutral = mountSelection([actor(0, [255, 255, 255])]);
    expect(button(neutral.holder, "恢复该方块的默认颜色").disabled).toBe(true);
  });

  it("restores a mixed multi-selection together", () => {
    const { holder, onPaint } = mountSelection([
      actor(0, [255, 255, 255]),
      actor(1, [8, 16, 32]),
    ]);

    act(() => button(holder, "恢复选中方块的默认颜色").click());

    expect(onPaint).toHaveBeenCalledWith([255, 255, 255]);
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

    expect(onColor).toHaveBeenCalledWith([255, 255, 255]);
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
