import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENVIRONMENT_PREVIEW, DEFAULT_MAP_SETTINGS } from "../tools/mapSettings";
import { MapSettingsDialog } from "../ui/MapSettingsDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

function mount(map: { revision: number; sceneKey: string } | null): HTMLElement {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(MapSettingsDialog, {
    open: true,
    settings: DEFAULT_MAP_SETTINGS,
    current: DEFAULT_MAP_SETTINGS,
    map,
    staged: false,
    canReset: false,
    busy: false,
    preview: DEFAULT_ENVIRONMENT_PREVIEW,
    previewLoading: false,
    previewBlocked: null,
    onPatch: vi.fn(),
    onPreview: vi.fn(),
    onReset: vi.fn(),
    onClose: vi.fn(),
  })));
  return holder;
}

function fact(holder: HTMLElement, label: string): HTMLElement | null {
  return Array.from(holder.querySelectorAll(".settings-facts > div"))
    .find((row) => row.querySelector("dt")?.textContent === label)
    ?.querySelector("dd") ?? null;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("map settings metadata", () => {
  it("shows the open map revision and complete Scene identity as read-only facts", () => {
    const sceneKey = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const holder = mount({ revision: 7, sceneKey });

    expect(fact(holder, "版本")?.textContent).toBe("r7");
    const scene = fact(holder, "Scene");
    expect(scene?.textContent).toBe(sceneKey);
    expect(scene?.title).toBe(sceneKey);
    expect(scene?.style.overflowWrap).toBe("anywhere");
  });

  it("omits identity rows when no map is open", () => {
    const holder = mount(null);

    expect(fact(holder, "版本")).toBeNull();
    expect(fact(holder, "Scene")).toBeNull();
  });
});
