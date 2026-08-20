import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../state/settingsStore";
import { useShortcutStore } from "../state/shortcutStore";
import { SettingsDialog } from "../ui/SettingsDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../scene/gpuSupport", () => ({
  gpuReport: () => ({ status: "hardware", adapter: "test GPU", reason: "", remedy: null }),
}));

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  useShortcutStore.getState().resetAll();
  localStorage.clear();
});

describe("settings shortcut reference", () => {
  it("follows custom bindings instead of retaining default labels", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(SettingsDialog, {
      open: true,
      settings: DEFAULT_SETTINGS,
      busy: false,
      fileSystemSupported: true,
      librariesMissing: [],
      onPatch: vi.fn(),
      onReset: vi.fn(),
      onClose: vi.fn(),
      onRootsChanged: vi.fn(),
    })));
    const about = [...holder.querySelectorAll("button")].find((button) => button.textContent === "关于");
    act(() => (about as HTMLButtonElement).click());
    expect(holder.textContent).toContain("查看和编辑键位");
    expect(holder.querySelector(".settings-keys")?.textContent).toContain("F1");
    expect(holder.querySelector(".settings-keys")?.textContent).toContain("G");
    expect(holder.querySelector(".settings-keys")?.textContent).toContain("V");

    act(() => useShortcutStore.getState().setBinding("help", {
      code: "F3", primary: false, alt: false, shift: false,
    }));
    expect(holder.querySelector(".settings-keys")?.textContent).toContain("F3");
    expect(holder.querySelector(".settings-keys")?.textContent).not.toContain("F1");
  });
});
