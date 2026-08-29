import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceDirectoryListing, SourceListResponse, SourceRoot } from "../api/contracts";
import { listMapDirectory, listMaps } from "../api/listMaps";
import { WorkspacePanel } from "../ui/WorkspacePanel";
import { clampTreeMenuPlacement } from "../ui/workspace/TreeContextMenu";
import { rootPathKey } from "../ui/workspace/sourceTree";
import { useShortcutStore } from "../state/shortcutStore";

vi.mock("../api/listMaps", () => ({
  listMaps: vi.fn(),
  listMapDirectory: vi.fn(),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Root[] = [];
const onImportSource = vi.fn();
const onPreviewPrefabPackage = vi.fn();
const onImportPrefabPackage = vi.fn();
const onError = vi.fn();
const directoryPickerDescriptor = Object.getOwnPropertyDescriptor(window, "showDirectoryPicker");
const ROOT: SourceRoot = {
  rootId: "R",
  directoryId: "R::",
  directory: "Maps",
  name: "Maps",
  available: true,
  isDefault: true,
};
const ROOT_DIRECTORY = {
  directoryId: "R::",
  rootId: "R",
  name: "Maps",
  relativePath: "",
  parentDirectoryId: null,
  isRoot: true,
} as const;
const ROOTS: SourceListResponse = {
  directory: "",
  truncated: false,
  sources: [],
  directories: [],
  breadcrumbs: [],
  summary: { directoryCount: 0, sourceCount: 1 },
  available: true,
  roots: [ROOT],
};
const LISTING: SourceDirectoryListing = {
  directory: "Maps",
  truncated: false,
  sources: [{
    sourceId: "R::alpha.data",
    name: "alpha.data",
    relativePath: "alpha.data",
    directoryId: "R::",
    size: 1,
    modifiedAt: "2026-08-13T00:00:00.000Z",
  }],
  directories: [],
  breadcrumbs: [ROOT_DIRECTORY],
  summary: { directoryCount: 0, sourceCount: 1 },
  currentDirectory: ROOT_DIRECTORY,
};

beforeEach(() => {
  Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: vi.fn() });
  vi.mocked(listMaps).mockResolvedValue(ROOTS);
  vi.mocked(listMapDirectory).mockResolvedValue(LISTING);
});

afterEach(() => {
  while (mounted.length) act(() => mounted.pop()?.unmount());
  document.body.replaceChildren();
  useShortcutStore.getState().resetAll();
  localStorage.clear();
  vi.clearAllMocks();
  if (directoryPickerDescriptor) Object.defineProperty(window, "showDirectoryPicker", directoryPickerDescriptor);
  else Reflect.deleteProperty(window, "showDirectoryPicker");
});

async function mountPanel(options: { prefabPackageImportAvailable?: boolean } = {}): Promise<HTMLElement> {
  const { prefabPackageImportAvailable = true } = options;
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  mounted.push(root);
  await act(async () => {
    root.render(createElement(WorkspacePanel, {
      entries: [],
      activeSceneKey: null,
      expandedPaths: [rootPathKey(ROOT)],
      width: 280,
      busy: false,
      rootsRevision: 0,
      onToggleExpanded: vi.fn(),
      onWidthChange: vi.fn(),
      onActivate: vi.fn(),
      onClose: vi.fn(),
      onImportSource,
      onPreviewPrefabPackage,
      onImportPrefabPackage: prefabPackageImportAvailable ? onImportPrefabPackage : undefined,
      onOpenDialog: vi.fn(),
      onError,
      onPathsChanged: vi.fn(),
      onPathsRemoved: vi.fn(),
      onOpenProject: vi.fn(),
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  return holder;
}

describe("workspace information architecture", () => {
  it("starts with the file directory and omits the current-map summary", async () => {
    const holder = await mountPanel();
    const panel = holder.querySelector('aside[aria-label="工作区"]');

    expect(panel?.querySelector(":scope > header")).toBeNull();
    expect(panel?.firstElementChild?.querySelector("h3")?.textContent).toBe("文件目录");
    expect(panel?.querySelector(".project-previews")).toBeNull();
    expect(panel?.textContent).not.toContain("当前地图");
  });
});

describe("workspace F2 routing", () => {
  it("opens rename for one selected file before the global help listener", async () => {
    const holder = await mountPanel();
    const row = holder.querySelector(".tree-row--file") as HTMLButtonElement;
    expect(row).not.toBeNull();
    act(() => {
      row.focus();
      row.click();
    });

    const bubbled = vi.fn();
    window.addEventListener("keydown", bubbled);
    const event = new KeyboardEvent("keydown", {
      key: "F2",
      code: "F2",
      bubbles: true,
      cancelable: true,
    });
    act(() => row.dispatchEvent(event));

    const input = holder.querySelector('[role="dialog"] input') as HTMLInputElement;
    expect(event.defaultPrevented).toBe(true);
    expect(bubbled).not.toHaveBeenCalled();
    expect(input?.value).toBe("alpha.data");
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 5]);
    window.removeEventListener("keydown", bubbled);
  });

  it("uses a customized file-tree rename chord", async () => {
    useShortcutStore.getState().setBinding("tree-rename", { code: "KeyM", primary: true, alt: false, shift: false });
    const holder = await mountPanel();
    const row = holder.querySelector(".tree-row--file") as HTMLButtonElement;
    act(() => { row.focus(); row.click(); });

    const oldKey = new KeyboardEvent("keydown", { key: "F2", code: "F2", bubbles: true, cancelable: true });
    act(() => row.dispatchEvent(oldKey));
    expect(holder.querySelector(".name-dialog")).toBeNull();

    const newKey = new KeyboardEvent("keydown", {
      key: "m", code: "KeyM", ctrlKey: true, bubbles: true, cancelable: true,
    });
    act(() => row.dispatchEvent(newKey));
    expect(newKey.defaultPrevented).toBe(true);
    expect(holder.querySelector(".name-dialog input")).not.toBeNull();
  });

  it("validates a project rename as .cugc instead of .data", async () => {
    vi.mocked(listMapDirectory).mockResolvedValue({
      ...LISTING,
      sources: [{
        ...LISTING.sources[0],
        sourceId: "R::测试项.cugc",
        name: "测试项.cugc",
        relativePath: "测试项.cugc",
        fileKind: "cugc",
      }],
    });
    const holder = await mountPanel();
    const row = holder.querySelector<HTMLButtonElement>(".tree-row--file");
    act(() => { row?.focus(); row?.click(); });
    act(() => row?.dispatchEvent(new KeyboardEvent("keydown", {
      key: "F2", code: "F2", bubbles: true, cancelable: true,
    })));

    expect(holder.querySelector<HTMLInputElement>(".name-dialog input")?.value).toBe("测试项.cugc");
    expect(holder.querySelector(".name-dialog-error")).toBeNull();
    expect(holder.querySelector(".name-dialog-hint")?.textContent).toContain(".cugc");
    expect(holder.querySelector<HTMLButtonElement>(".name-dialog .primary-command")?.disabled).toBe(false);
  });

  it("keeps a UGCP rename on the prefab-package extension", async () => {
    vi.mocked(listMapDirectory).mockResolvedValue({
      ...LISTING,
      sources: [{
        ...LISTING.sources[0],
        sourceId: "R::桥梁.ugcp",
        name: "桥梁.ugcp",
        relativePath: "桥梁.ugcp",
        fileKind: "ugcp",
      }],
    });
    const holder = await mountPanel();
    const row = holder.querySelector<HTMLButtonElement>(".tree-row--file");
    act(() => { row?.focus(); row?.click(); });
    act(() => row?.dispatchEvent(new KeyboardEvent("keydown", {
      key: "F2", code: "F2", bubbles: true, cancelable: true,
    })));

    expect(holder.querySelector<HTMLInputElement>(".name-dialog input")?.value).toBe("桥梁.ugcp");
    expect(holder.querySelector(".name-dialog-error")).toBeNull();
    expect(holder.querySelector(".name-dialog-hint")?.textContent).toContain(".ugcp");
    expect(holder.querySelector<HTMLButtonElement>(".name-dialog .primary-command")?.disabled).toBe(false);
  });
});

describe("workspace file type presentation", () => {
  it("uses distinct data and UGCP icons and routes their open actions separately", async () => {
    const ugcp = {
      ...LISTING.sources[0],
      sourceId: "R::bridge.ugcp",
      name: "bridge.ugcp",
      relativePath: "bridge.ugcp",
      fileKind: "ugcp" as const,
    };
    vi.mocked(listMapDirectory).mockResolvedValue({
      ...LISTING,
      sources: [LISTING.sources[0], ugcp],
      summary: { directoryCount: 0, sourceCount: 2 },
    });
    const holder = await mountPanel();
    const dataIcon = holder.querySelector<HTMLElement>('[data-file-kind="data"]');
    const ugcpIcon = holder.querySelector<HTMLElement>('[data-file-kind="prefab-package"]');

    expect(dataIcon?.dataset.fileIcon).toBe("map");
    expect(ugcpIcon?.dataset.fileIcon).toBe("package-open");
    expect(dataIcon?.classList.contains("is-data")).toBe(true);
    expect(ugcpIcon?.classList.contains("is-prefab-package")).toBe(true);

    const rows = [...holder.querySelectorAll<HTMLButtonElement>(".tree-row--file")];
    const dataRow = rows.find((row) => row.textContent?.includes("alpha.data"));
    const ugcpRow = rows.find((row) => row.textContent?.includes("bridge.ugcp"));
    act(() => dataRow?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(onImportSource).toHaveBeenCalledWith(LISTING.sources[0]);
    expect(onPreviewPrefabPackage).not.toHaveBeenCalled();
    expect(onImportPrefabPackage).not.toHaveBeenCalled();

    act(() => ugcpRow?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(onPreviewPrefabPackage).toHaveBeenCalledWith(ugcp);
    expect(onImportPrefabPackage).not.toHaveBeenCalled();
    expect(onImportSource).toHaveBeenCalledTimes(1);
  });

  it("keeps preview as the UGCP primary action and import as an explicit menu command", async () => {
    vi.mocked(listMapDirectory).mockResolvedValue({
      ...LISTING,
      sources: [{
        ...LISTING.sources[0],
        sourceId: "R::bridge.ugcp",
        name: "bridge.ugcp",
        relativePath: "bridge.ugcp",
        fileKind: "ugcp",
      }],
    });
    const holder = await mountPanel();
    const more = holder.querySelector<HTMLButtonElement>('[aria-label="更多操作：bridge.ugcp"]');
    act(() => more?.click());
    const items = [...holder.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(items[0]?.textContent).toContain("独立预览与编辑");
    const importItem = items.find((item) => item.textContent?.includes("导入预制件包"));
    expect(importItem?.disabled).toBe(false);
    act(() => importItem?.click());
    expect(onImportPrefabPackage).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "R::bridge.ugcp" }));
    expect(onPreviewPrefabPackage).not.toHaveBeenCalled();
  });

  it("keeps UGCP draft preview available while only explicit import needs an editable project", async () => {
    vi.mocked(listMapDirectory).mockResolvedValue({
      ...LISTING,
      sources: [{
        ...LISTING.sources[0],
        sourceId: "R::bridge.ugcp",
        name: "bridge.ugcp",
        relativePath: "bridge.ugcp",
        fileKind: "ugcp",
      }],
    });
    const holder = await mountPanel({ prefabPackageImportAvailable: false });
    const row = holder.querySelector<HTMLButtonElement>(".tree-row--prefab-package");

    expect(row?.title).toContain("双击独立预览与编辑");
    act(() => row?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(onPreviewPrefabPackage).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "R::bridge.ugcp" }));
    expect(onImportPrefabPackage).not.toHaveBeenCalled();
    expect(onImportSource).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    const more = holder.querySelector<HTMLButtonElement>('[aria-label="更多操作：bridge.ugcp"]');
    act(() => more?.click());
    const importItem = [...holder.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes("导入预制件包"));
    expect(importItem?.disabled).toBe(true);
    expect(importItem?.textContent).toContain("请先打开可编辑项目");
  });
});

describe("workspace tree row actions", () => {
  it("opens the shared file menu from an explicit, keyboard-focusable button", async () => {
    const holder = await mountPanel();
    const more = holder.querySelector<HTMLButtonElement>('[aria-label="更多操作：alpha.data"]');
    expect(more).not.toBeNull();
    expect(more?.getAttribute("aria-haspopup")).toBe("menu");
    expect(more?.tabIndex).toBe(0);

    act(() => {
      more?.focus();
      more?.click();
    });

    expect(more?.getAttribute("aria-expanded")).toBe("true");
    const menu = holder.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();
    expect([...menu!.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(expect.arrayContaining([
      "打开地图",
      "创建副本",
      expect.stringContaining("重命名"),
      expect.stringContaining("删除"),
    ]));

    const rename = [...menu!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes("重命名"));
    act(() => rename?.click());
    expect(holder.querySelector<HTMLInputElement>('.name-dialog input')?.value).toBe("alpha.data");
  });

  it("keeps the desktop context-menu path working on the clicked row", async () => {
    const holder = await mountPanel();
    const row = holder.querySelector<HTMLButtonElement>(".tree-row--file");
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: 120,
      clientY: 80,
    });
    act(() => row?.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(true);
    expect(row?.classList.contains("is-selected")).toBe(true);
    expect(holder.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("keeps a short-screen menu open while its own scroll container moves", async () => {
    const holder = await mountPanel();
    const more = holder.querySelector<HTMLButtonElement>('[aria-label="更多操作：alpha.data"]');
    act(() => more?.click());
    const menu = holder.querySelector<HTMLElement>('[role="menu"]');
    expect(menu).not.toBeNull();

    act(() => menu?.dispatchEvent(new Event("scroll")));
    expect(holder.querySelector('[role="menu"]')).toBe(menu);

    const tree = holder.querySelector<HTMLElement>(".workspace-tree");
    act(() => tree?.dispatchEvent(new Event("scroll")));
    expect(holder.querySelector('[role="menu"]')).toBeNull();
  });

  it("returns keyboard focus to the more-actions button after Escape", async () => {
    const holder = await mountPanel();
    const more = holder.querySelector<HTMLButtonElement>('[aria-label="更多操作：alpha.data"]');
    act(() => {
      more?.focus();
      more?.click();
    });
    expect(document.activeElement?.getAttribute("role")).toBe("menuitem");

    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => window.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(holder.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("closes on Tab from the roving menu and returns focus to its trigger", async () => {
    const holder = await mountPanel();
    const more = holder.querySelector<HTMLButtonElement>('[aria-label="更多操作：alpha.data"]');
    act(() => more?.click());
    const menu = holder.querySelector<HTMLElement>('[role="menu"]');
    const menuItems = [...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
    expect(menuItems.filter((item) => item.tabIndex === 0)).toHaveLength(1);

    act(() => menu?.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })));
    expect(holder.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });
});

describe("workspace tree menu geometry", () => {
  it("clamps inside visual viewport offsets and every safe-area inset", () => {
    expect(clampTreeMenuPlacement(
      { x: 300, y: 190 },
      { width: 178, height: 300 },
      { left: 5, top: 7, width: 320, height: 200 },
      { top: 20, right: 12, bottom: 30, left: 16 },
    )).toEqual({ left: 131, top: 31, maxWidth: 284, maxHeight: 142 });
  });

  it("shrinks an oversized menu into an extremely narrow visual viewport", () => {
    expect(clampTreeMenuPlacement(
      { x: -100, y: -100 },
      { width: 500, height: 500 },
      { left: 11, top: 13, width: 180, height: 120 },
    )).toEqual({ left: 15, top: 17, maxWidth: 172, maxHeight: 112 });
  });

  it("applies the narrowed visual viewport width to the mounted menu", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const viewport = {
      offsetLeft: 11,
      offsetTop: 13,
      width: 180,
      height: 120,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    try {
      const holder = await mountPanel();
      const more = holder.querySelector<HTMLButtonElement>('[aria-label="更多操作：alpha.data"]');
      act(() => more?.click());

      const menu = holder.querySelector<HTMLElement>('[role="menu"]');
      expect(menu?.style.left).toBe("15px");
      expect(menu?.style.minWidth).toBe("172px");
      expect(menu?.style.maxWidth).toBe("172px");
    } finally {
      if (descriptor) Object.defineProperty(window, "visualViewport", descriptor);
      else Reflect.deleteProperty(window, "visualViewport");
    }
  });
});
