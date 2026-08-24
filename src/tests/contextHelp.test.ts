import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { CONTEXT_HELP_OPEN_SELECTOR, ContextHelp } from "../ui/ContextHelp";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mount() {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(ContextHelp, {
    label: "查看详细说明",
    children: "这是一段详细说明。",
  })));
  const help = holder.querySelector<HTMLElement>(".context-help");
  const button = holder.querySelector<HTMLButtonElement>(".context-help-trigger");
  if (!help || !button) throw new Error("missing contextual help");
  return { holder, help, button };
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("ContextHelp", () => {
  it("publishes a stable open marker for an enclosing modal Escape guard", () => {
    const { holder, help, button } = mount();

    expect(help.dataset.contextHelpOpen).toBe("false");
    expect(holder.querySelector(CONTEXT_HELP_OPEN_SELECTOR)).toBeNull();

    act(() => button.focus());
    expect(help.dataset.contextHelpOpen).toBe("true");
    expect(holder.querySelector(CONTEXT_HELP_OPEN_SELECTOR)).toBe(help);
    expect(holder.querySelector('[role="tooltip"]')?.textContent).toBe("这是一段详细说明。");

    act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(help.dataset.contextHelpOpen).toBe("false");
    expect(holder.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("keeps the marker open while click-pinned and clears it on outside press", () => {
    const { help, button } = mount();

    act(() => button.click());
    act(() => help.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
    expect(help.dataset.contextHelpOpen).toBe("true");

    act(() => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(help.dataset.contextHelpOpen).toBe("false");
  });
});
