import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SNAP } from "../editor/gizmo";
import { TransformToggle } from "../ui/editor/TransformToggle";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mount(moveStep = 1, options: { compactSelection?: boolean; accepted?: boolean } = {}) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  const onMoveStep = vi.fn(() => options.accepted ?? true);
  roots.push(root);
  act(() => root.render(createElement(TransformToggle, {
    mode: "translate",
    snapping: true,
    snap: DEFAULT_SNAP,
    moveStep,
    compactSelection: options.compactSelection ?? false,
    selectionCount: 1,
    capabilities: { rotateAxes: [true, true, true], scale: true },
    onMode: vi.fn(),
    onSnapping: vi.fn(),
    onMoveStep,
  })));
  const input = holder.querySelector<HTMLInputElement>('input[aria-label="单次移动格数"]');
  if (!input) throw new Error("missing transformer movement-step input");
  return { holder, input, onMoveStep };
}

function type(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    input.focus();
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("transformer movement-step control", () => {
  it("shows a two-decimal value and the supported hundredth-cell range", () => {
    const { holder, input } = mount(3.5);
    expect(holder.textContent).toContain("单次移动");
    expect(input.value).toBe("3.50");
    expect(input.min).toBe("0.01");
    expect(input.max).toBe("256");
    expect(input.step).toBe("0.01");
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });

  it("rounds on commit and restores invalid in-progress input", () => {
    const { input, onMoveStep } = mount(1);
    type(input, "2.349");
    act(() => input.blur());
    expect(onMoveStep).toHaveBeenCalledWith(2.35);
    expect(input.value).toBe("2.35");

    type(input, "");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    act(() => input.blur());
    expect(onMoveStep).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("1.00");

    type(input, "300");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    act(() => input.blur());
    expect(onMoveStep).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("1.00");
  });

  it("cancels a valid draft with Escape instead of committing it", () => {
    const { input, onMoveStep } = mount(1);
    type(input, "2.50");
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));

    expect(onMoveStep).not.toHaveBeenCalled();
    expect(input.value).toBe("1.00");
    expect(document.activeElement).not.toBe(input);
  });

  it("restores the persisted value when the parent rejects a commit", () => {
    const { input, onMoveStep } = mount(1, { accepted: false });
    type(input, "2.50");
    act(() => input.blur());

    expect(onMoveStep).toHaveBeenCalledWith(2.5);
    expect(input.value).toBe("1.00");
  });

  it("announces the actual whole-cell step for compact and mixed selections", () => {
    const { holder, input } = mount(0.49, { compactSelection: true });
    expect(holder.textContent).toContain("当前选区实际 0.00 格");
    expect(input.getAttribute("aria-describedby")).not.toBeNull();
    expect(input.closest("label")?.title).toContain("设置为 0.49 格");
  });
});
