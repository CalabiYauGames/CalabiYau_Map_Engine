import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextShortcutHints } from "../ui/ContextShortcutHints";
import { KeyboardHelpDialog } from "../ui/KeyboardHelpDialog";
import { useShortcutStore } from "../state/shortcutStore";
import type { ShortcutSection } from "../ui/shortcuts";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const APP_CSS = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");
const SECTIONS: ShortcutSection[] = [{
  id: "viewer",
  title: "视图",
  entries: [{ id: "home", keys: ["Home"], action: "默认视角", note: "按地图范围复位" }],
}];
const EDITABLE_SECTIONS: ShortcutSection[] = [{
  id: "global",
  title: "全局",
  entries: [
    { id: "help", command: "help", keys: ["F1"], action: "查看键位" },
    { id: "viewer-focus", command: "viewer-focus", keys: ["F"], action: "聚焦选中 Actor" },
  ],
}];

function HelpFocusHarness() {
  const [open, setOpen] = useState(false);
  return createElement("div", null,
    createElement("button", { type: "button", onClick: () => setOpen(true) }, "open help"),
    createElement(KeyboardHelpDialog, { open, sections: SECTIONS, onClose: () => setOpen(false) }),
  );
}

function cssRule(source: string, selector: string): string {
  const start = source.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  const bodyStart = source.indexOf("{", start) + 1;
  const end = source.indexOf("}", bodyStart);
  return source.slice(bodyStart, end);
}

function px(rule: string, property: string): number {
  const match = rule.match(new RegExp(`(?:^|;)\\s*${property}:\\s*(\\d+)px(?:;|$)`));
  expect(match, property).not.toBeNull();
  return Number(match?.[1]);
}

function mount(node: React.ReactNode): HTMLElement {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(node));
  return holder;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  useShortcutStore.getState().resetAll();
  localStorage.clear();
});

describe("keyboard help", () => {
  it("renders the reference as a modal and closes with Escape", () => {
    const close = vi.fn();
    const underneath = vi.fn();
    window.addEventListener("keydown", underneath);
    const holder = mount(createElement(KeyboardHelpDialog, { open: true, sections: SECTIONS, onClose: close }));
    expect(holder.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(holder.querySelector('[role="dialog"]'));
    expect(holder.textContent).toContain("默认视角");
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(close).toHaveBeenCalledOnce();
    expect(underneath).not.toHaveBeenCalled();
    window.removeEventListener("keydown", underneath);
  });

  it("restores focus to the control that opened it", () => {
    const holder = mount(createElement(HelpFocusHarness));
    const trigger = holder.querySelector("button") as HTMLButtonElement;
    act(() => {
      trigger.focus();
      trigger.click();
    });
    expect(document.activeElement).toBe(holder.querySelector('[role="dialog"]'));

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    })));
    expect(holder.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps viewport keys from reaching listeners below the open help", () => {
    const underneath = vi.fn();
    window.addEventListener("keydown", underneath);
    const holder = mount(createElement(KeyboardHelpDialog, { open: true, sections: SECTIONS, onClose: vi.fn() }));
    const dialog = holder.querySelector('[role="dialog"]') as HTMLElement;

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "w",
      code: "KeyW",
      bubbles: true,
      cancelable: true,
    })));

    expect(underneath).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(dialog);
    window.removeEventListener("keydown", underneath);
  });

  it("shows current actions and exposes the full reference button", () => {
    const open = vi.fn();
    const holder = mount(createElement(ContextShortcutHints, {
      items: [{ id: "paste", keys: ["左键"], action: "放下粘贴" }],
      onOpen: open,
    }));
    expect(holder.textContent).toContain("放下粘贴");
    const button = holder.querySelector("button") as HTMLButtonElement;
    act(() => button.click());
    expect(open).toHaveBeenCalledOnce();
  });

  it("captures and immediately publishes an edited binding", () => {
    const holder = mount(createElement(KeyboardHelpDialog, { open: true, sections: EDITABLE_SECTIONS, onClose: vi.fn() }));
    const edit = [...holder.querySelectorAll("button")].find((button) => button.textContent?.includes("编辑键位")) as HTMLButtonElement;
    act(() => edit.click());
    const binding = holder.querySelector(".shortcut-binding-button") as HTMLButtonElement;
    act(() => binding.click());
    expect(binding.textContent).toContain("请按新键位");

    // Real keyboards report the modifier before the letter. Capturing must
    // stay armed through that first event.
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Control", code: "ControlLeft", ctrlKey: true, bubbles: true, cancelable: true,
    })));
    expect(binding.textContent).toContain("请按新键位");
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true,
    })));
    expect(useShortcutStore.getState().bindings.help).toEqual([{ code: "KeyK", primary: true, alt: false, shift: false }]);
  });

  it("keeps capture armed and explains a chord conflict without saving it", () => {
    const holder = mount(createElement(KeyboardHelpDialog, { open: true, sections: EDITABLE_SECTIONS, onClose: vi.fn() }));
    const edit = [...holder.querySelectorAll("button")].find((button) => button.textContent?.includes("编辑键位")) as HTMLButtonElement;
    act(() => edit.click());
    const binding = holder.querySelector(".shortcut-binding-button") as HTMLButtonElement;
    act(() => binding.click());
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "f", code: "KeyF", bubbles: true, cancelable: true,
    })));

    expect(useShortcutStore.getState().bindings.help).toEqual([{ code: "F1", primary: false, alt: false, shift: false }]);
    expect(binding.textContent).toContain("请按新键位");
    expect(holder.querySelector('[role="alert"]')?.textContent).toContain("聚焦选中 Actor");
    expect(holder.querySelector('[role="alert"]')?.textContent).toContain("请按其他键位");
  });
});

describe("narrow viewport shortcut layout", () => {
  it("clips to the viewport and keeps the transform dock above the hints", () => {
    const strip = cssRule(APP_CSS, ".viewport-shortcuts");
    const items = cssRule(APP_CSS, ".viewport-shortcut-items");
    const help = cssRule(APP_CSS, ".viewport-shortcut-help");
    const transformDock = cssRule(APP_CSS, ".viewport-dock--transform");
    expect(strip).toContain("max-width: calc(100% - 24px)");
    expect(strip).toContain("overflow: hidden");
    expect(items).toContain("min-width: 0");
    expect(items).toContain("overflow: hidden");
    expect(help).toContain("flex: 0 0 auto");
    const stripBottom = px(strip, "bottom");
    const stripHeight = px(strip, "min-height");
    expect(stripBottom).toBe(12);
    expect(px(transformDock, "bottom")).toBe(54);
    expect(px(transformDock, "bottom")).toBeGreaterThan(stripBottom + stripHeight);

    const narrowStart = APP_CSS.indexOf("@media (max-width: 520px)");
    expect(narrowStart).toBeGreaterThanOrEqual(0);
    const narrow = APP_CSS.slice(narrowStart);
    expect(cssRule(narrow, ".viewport-shortcut:nth-child(n+2)")).toContain("display: none");
    expect(cssRule(narrow, ".viewport-shortcut-label, .viewport-shortcut-help > span")).toContain("display: none");

    const narrowStrip = cssRule(narrow, ".viewport-shortcuts");
    const narrowTransformDock = cssRule(narrow, ".viewport-dock--transform");
    expect(narrowTransformDock).toContain("max-width: calc(100% - 16px)");
    expect(narrowTransformDock).toContain("overflow-x: auto");
    expect(px(narrowStrip, "bottom")).toBe(8);
    expect(px(narrowTransformDock, "bottom")).toBe(50);
    expect(px(narrowTransformDock, "bottom")).toBeGreaterThan(px(narrowStrip, "bottom") + stripHeight);
  });
});
