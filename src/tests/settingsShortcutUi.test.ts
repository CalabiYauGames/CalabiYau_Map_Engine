import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../state/settingsStore";
import { SettingsDialog } from "../ui/SettingsDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../scene/gpuSupport", () => ({
  gpuReport: (preference = "high-performance") => ({
    status: "hardware",
    adapter: preference === "high-performance" ? "test discrete GPU" : "test integrated GPU",
    reason: null,
    remedy: null,
  }),
  gpuPreferenceOptions: () => [
    { preference: "default", report: { status: "hardware", adapter: "test integrated GPU", reason: null, remedy: null } },
    { preference: "high-performance", report: { status: "hardware", adapter: "test discrete GPU", reason: null, remedy: null } },
    { preference: "low-power", report: { status: "hardware", adapter: "test integrated GPU", reason: null, remedy: null } },
  ],
}));

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  localStorage.clear();
});

describe("settings about versions", () => {
  it("replaces the operation reference with independently versioned modules", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(SettingsDialog, {
      open: true,
      settings: DEFAULT_SETTINGS,
      activeGpu: {
        accelerated: true,
        report: { status: "hardware", adapter: "live main viewport GPU", reason: null, remedy: null },
      },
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
    const facts = new Map([...holder.querySelectorAll(".settings-facts > div")].map((row) => [
      row.querySelector("dt")?.textContent,
      row.querySelector("dd")?.textContent,
    ]));
    expect(facts.get("版本")).toBe("0.0.3");
    expect(facts.get("地图")).toBe("V7");
    expect(facts.get("CUGC 容器")).toBe("V1");
    expect(facts.get("CUGC Schema")).toBe("2.0.0");
    expect(facts.get("UGCP")).toBe("V2");
    expect(facts.get("WASM 协议")).toBe("V4");
    expect(facts.get("工作区存储")).toBe("V3");
    expect(facts.get("图形适配器")).toBe("live main viewport GPU");
    expect(holder.textContent).not.toContain("地图解析");
    expect(holder.textContent).not.toContain("操作说明");
    expect(holder.querySelector(".settings-keys")).toBeNull();
  });

  it("offers the detected GPU policies from the display pane", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    const onPatch = vi.fn();
    root = createRoot(holder);
    act(() => root?.render(createElement(SettingsDialog, {
      open: true,
      settings: DEFAULT_SETTINGS,
      activeGpu: {
        accelerated: true,
        report: { status: "hardware", adapter: "live main viewport GPU", reason: null, remedy: null },
      },
      busy: false,
      fileSystemSupported: true,
      librariesMissing: [],
      onPatch,
      onReset: vi.fn(),
      onClose: vi.fn(),
      onRootsChanged: vi.fn(),
    })));
    const display = [...holder.querySelectorAll("button")].find((button) => button.textContent === "显示与渲染");
    act(() => (display as HTMLButtonElement).click());
    const label = [...holder.querySelectorAll("label")].find((candidate) => candidate.textContent === "渲染 GPU");
    const select = document.getElementById(label?.htmlFor ?? "") as HTMLSelectElement;
    expect(select.value).toBe("high-performance");
    expect([...select.options].map((option) => option.textContent)).toEqual([
      "系统自动 · test integrated GPU",
      "高性能优先 · test discrete GPU",
      "节能优先 · test integrated GPU",
    ]);
    act(() => {
      select.value = "low-power";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onPatch).toHaveBeenCalledWith({ gpuPreference: "low-power" });
    expect(holder.textContent).toContain("当前渲染适配器：live main viewport GPU");
  });
});
