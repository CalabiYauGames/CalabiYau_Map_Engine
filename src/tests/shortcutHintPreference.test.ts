import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useViewPreferencesStore } from "../state/viewPreferencesStore";
import { ContextShortcutHints } from "../ui/ContextShortcutHints";
import { KeyboardHelpDialog } from "../ui/KeyboardHelpDialog";
import type { ShortcutSection } from "../ui/shortcuts";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const APP_CSS = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");
const SECTIONS: ShortcutSection[] = [{
  id: "viewer",
  title: "视图",
  entries: [{ id: "home", keys: ["Home"], action: "默认视角" }],
}];

function mount(node: React.ReactNode): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(node));
  return holder;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  useViewPreferencesStore.getState().setShowShortcutHints(true);
  localStorage.clear();
});

describe("shortcut hint preference", () => {
  it("hides and restores the viewport hints from keyboard settings", () => {
    const holder = mount(createElement("div", null,
      createElement(ContextShortcutHints, {
        items: [{ id: "paste", keys: ["左键"], action: "放下粘贴" }],
        onOpen: vi.fn(),
      }),
      createElement(KeyboardHelpDialog, { open: true, sections: SECTIONS, onClose: vi.fn() }),
    ));
    const toggle = holder.querySelector('.shortcut-hint-preference input[type="checkbox"]') as HTMLInputElement;
    expect(toggle.checked).toBe(true);
    expect(holder.querySelector(".viewport-shortcuts")).not.toBeNull();

    act(() => toggle.click());
    expect(useViewPreferencesStore.getState().showShortcutHints).toBe(false);
    expect(holder.querySelector(".viewport-shortcuts")).toBeNull();
    expect(holder.querySelector('[role="dialog"]')).not.toBeNull();
    expect(localStorage.getItem("map-engine.view-preferences.v1")).toContain('"showShortcutHints":false');

    act(() => toggle.click());
    expect(holder.querySelector(".viewport-shortcuts")).not.toBeNull();
  });

  it("moves remaining viewport controls into the freed corner", () => {
    expect(APP_CSS).toContain(
      ".viewport-stage:not(:has(.viewport-shortcuts)) .viewport-dock { bottom: 12px; }",
    );
    expect(APP_CSS).toContain(
      ".viewport-stage:not(:has(.viewport-shortcuts)):has(.viewport-dock:not(.viewport-dock--transform)) .viewport-dock--transform { bottom: 52px; }",
    );
    const narrow = APP_CSS.slice(APP_CSS.indexOf("@media (max-width: 520px)"));
    expect(narrow).toContain(
      ".viewport-stage:not(:has(.viewport-shortcuts)) .viewport-dock { bottom: 8px; }",
    );
    expect(narrow).toContain(
      ".viewport-stage:not(:has(.viewport-shortcuts)):has(.viewport-dock:not(.viewport-dock--transform)) .viewport-dock--transform { bottom: 48px; }",
    );
  });
});
