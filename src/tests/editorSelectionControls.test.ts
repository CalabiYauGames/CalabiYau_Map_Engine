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

function mountSelection(actors: EditorActor[], onPaint = vi.fn(), onClearSelection = vi.fn()): {
  holder: HTMLElement;
  onPaint: ReturnType<typeof vi.fn>;
  onClearSelection: ReturnType<typeof vi.fn>;
} {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(SelectionInspector, {
    actors,
    itemFor: () => null,
    onPaint,
    onMoveTo: vi.fn(),
    onTransform: vi.fn(),
    onMove: vi.fn(),
    onRotate: vi.fn(),
    onDuplicate: vi.fn(),
    onCopy: vi.fn(),
    onDelete: vi.fn(),
    onClearSelection,
    onFocus: vi.fn(),
    linkFor: () => null,
    onDisconnect: vi.fn(),
    attributeFor: () => null,
    onParams: vi.fn(),
  })));
  return { holder, onPaint, onClearSelection };
}

function button(holder: HTMLElement, label: string): HTMLButtonElement {
  const found = holder.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!found) throw new Error(`missing button: ${label}`);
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
});

describe("placement colour control", () => {
  it("restores the colour used by newly placed items", () => {
    const holder = document.createElement("div");
    document.body.append(holder);
    const root = createRoot(holder);
    roots.push(root);
    const onColor = vi.fn();
    act(() => root.render(createElement(EditMenu, {
      x: 20,
      y: 20,
      tool: "place",
      itemId: 1,
      color: [3, 5, 8],
      rotationIndex: 0,
      buildHeight: 0,
      buildHeightMax: 16,
      fillMode: "solid",
      regionBox: null,
      regionFace: null,
      grid: { x: 16, y: 16, z: 16 },
      selectionCount: 0,
      stamp: null,
      pasting: false,
      onColor,
      onRotation: vi.fn(),
      onBuildHeight: vi.fn(),
      onFillMode: vi.fn(),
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
