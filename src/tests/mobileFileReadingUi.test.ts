import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SourceDirectoryListing, SourceListResponse } from "../api/contracts";
import { listMaps } from "../api/listMaps";
import { DEFAULT_SETTINGS } from "../state/settingsStore";
import { OpenMapDialog } from "../ui/OpenMapDialog";
import { SettingsDialog } from "../ui/SettingsDialog";
import { TopToolbar } from "../ui/TopToolbar";
import { WorkspacePanel } from "../ui/WorkspacePanel";
import { INPUT_INTERFACE_QUERIES } from "../ui/inputInterface";

vi.mock("../api/listMaps", () => ({
  listMaps: vi.fn(),
  listMapDirectory: vi.fn(),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeMediaQueryList extends EventTarget {
  onchange: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null = null;
  constructor(readonly media: string, public matches: boolean) { super(); }
}

const roots: Root[] = [];
let restoreMatchMedia: (() => void) | null = null;
let restoreDirectoryPicker: (() => void) | null = null;

function installCapabilities(signals: {
  coarsePointer?: boolean;
  noHover?: boolean;
  anyFinePointer?: boolean;
  anyHover?: boolean;
}, directorySupported = true): void {
  restoreMatchMedia?.();
  restoreDirectoryPicker?.();
  const matchMediaDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
  const pickerDescriptor = Object.getOwnPropertyDescriptor(window, "showDirectoryPicker");
  const values = new Map<string, FakeMediaQueryList>([
    [INPUT_INTERFACE_QUERIES.coarsePointer, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.coarsePointer, signals.coarsePointer ?? false)],
    [INPUT_INTERFACE_QUERIES.noHover, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.noHover, signals.noHover ?? false)],
    [INPUT_INTERFACE_QUERIES.anyFinePointer, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.anyFinePointer, signals.anyFinePointer ?? false)],
    [INPUT_INTERFACE_QUERIES.anyHover, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.anyHover, signals.anyHover ?? false)],
  ]);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => values.get(query) ?? new FakeMediaQueryList(query, false),
  });
  if (directorySupported) Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: vi.fn() });
  else Reflect.deleteProperty(window, "showDirectoryPicker");
  restoreMatchMedia = () => {
    if (matchMediaDescriptor) Object.defineProperty(window, "matchMedia", matchMediaDescriptor);
    else Reflect.deleteProperty(window, "matchMedia");
    restoreMatchMedia = null;
  };
  restoreDirectoryPicker = () => {
    if (pickerDescriptor) Object.defineProperty(window, "showDirectoryPicker", pickerDescriptor);
    else Reflect.deleteProperty(window, "showDirectoryPicker");
    restoreDirectoryPicker = null;
  };
}

function mount(node: React.ReactNode): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(node));
  return holder;
}

function openDialog(overrides: Partial<React.ComponentProps<typeof OpenMapDialog>> = {}) {
  return createElement(OpenMapDialog, {
    open: true,
    listing: null,
    currentDirectoryId: null,
    busy: false,
    onClose: vi.fn(),
    onRefresh: vi.fn(),
    onBrowseDirectory: vi.fn(),
    onBrowseRoots: vi.fn(),
    onSelect: vi.fn(),
    onSelectFiles: vi.fn(),
    onAddRoot: vi.fn(async () => undefined),
    ...overrides,
  });
}

function pointerDown(pointerType: string): Event {
  const event = new Event("pointerdown", { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  return event;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  restoreMatchMedia?.();
  restoreDirectoryPicker?.();
  localStorage.clear();
  vi.clearAllMocks();
});

describe("system map file picker UI", () => {
  it("supports cancellation, multiple selection, and choosing the same named file twice", () => {
    installCapabilities({ coarsePointer: true, noHover: true });
    const onSelectFiles = vi.fn();
    const holder = mount(openDialog({ onSelectFiles }));
    const input = holder.querySelector<HTMLInputElement>('input[type="file"]');

    expect(input).not.toBeNull();
    expect(input?.multiple).toBe(true);
    expect(input?.accept).toBe(".cugc,.data");
    expect(holder.textContent).toContain("打开 .cugc 会直接加载项目");
    expect(holder.textContent).toContain("打开 .data 会基于地图内容创建一个未保存项目");
    expect(holder.textContent).toContain("不能覆盖原文件");
    expect(holder.textContent).toContain("不会对该文件自动保存");
    expect(holder.textContent).not.toContain("新增目录");
    expect(holder.textContent).not.toContain("刷新目录");

    Object.defineProperty(input, "files", { configurable: true, value: [] });
    act(() => input?.dispatchEvent(new Event("change", { bubbles: true })));
    expect(onSelectFiles).not.toHaveBeenCalled();

    const same = new File(["map"], "same.data", { type: "application/octet-stream" });
    Object.defineProperty(input, "files", { configurable: true, value: [same] });
    act(() => input?.dispatchEvent(new Event("change", { bubbles: true })));
    act(() => input?.dispatchEvent(new Event("change", { bubbles: true })));
    expect(onSelectFiles).toHaveBeenCalledTimes(2);
    expect(onSelectFiles).toHaveBeenNthCalledWith(1, [same]);
    expect(input?.value).toBe("");
  });

  it("keeps a hybrid PC on directory access even after a touch event", () => {
    installCapabilities({ coarsePointer: true, noHover: true, anyFinePointer: true });
    const holder = mount(openDialog());
    expect(holder.querySelector('input[type="file"]')).toBeNull();
    expect(holder.textContent).toContain("新增目录");
    expect(holder.textContent).toContain("刷新目录");

    act(() => window.dispatchEvent(pointerDown("touch")));
    expect(holder.querySelector('input[type="file"]')).toBeNull();
    expect(holder.textContent).toContain("新增目录");
  });

  it("falls back to the system picker when a fine-pointer browser lacks directory access", () => {
    installCapabilities({ anyFinePointer: true, anyHover: true }, false);
    const holder = mount(openDialog());
    expect(holder.querySelector('input[type="file"]')).not.toBeNull();
    expect(holder.textContent).not.toContain("请改用 Chrome 或 Edge");
  });
});

describe("picker and directory surfaces stay separate", () => {
  it("keeps UGCP packages in the persistent tree instead of the open-project dialog", () => {
    installCapabilities({ anyFinePointer: true, anyHover: true });
    const currentDirectory = {
      directoryId: "R::",
      rootId: "R",
      name: "Maps",
      relativePath: "",
      parentDirectoryId: null,
      isRoot: true,
    } as const;
    const listing: SourceDirectoryListing = {
      directory: "Maps",
      truncated: false,
      sources: [{
        sourceId: "R::bridge.ugcp",
        name: "bridge.ugcp",
        fileKind: "ugcp",
        relativePath: "bridge.ugcp",
        directoryId: "R::",
        size: 4,
        modifiedAt: "2026-08-27T00:00:00.000Z",
      }],
      directories: [],
      breadcrumbs: [currentDirectory],
      summary: { directoryCount: 0, sourceCount: 1 },
      currentDirectory,
    };
    const holder = mount(openDialog({ listing, currentDirectoryId: "R::" }));

    expect(holder.textContent).not.toContain("bridge.ugcp");
    expect(holder.textContent).toContain("该目录中没有文件夹、.cugc 项目或 .data 地图文件");
  });

  it("does not load or render the directory tree in picker mode", async () => {
    installCapabilities({ coarsePointer: true, noHover: true });
    vi.mocked(listMaps).mockResolvedValue({
      directory: "", truncated: false, sources: [], directories: [], breadcrumbs: [],
      summary: { directoryCount: 0, sourceCount: 0 }, available: true, roots: [],
    } satisfies SourceListResponse);
    const holder = document.body.appendChild(document.createElement("div"));
    const root = createRoot(holder);
    roots.push(root);
    await act(async () => {
      root.render(createElement(WorkspacePanel, {
        entries: [], activeSceneKey: null, expandedPaths: [], width: 280, busy: false, rootsRevision: 0,
        onToggleExpanded: vi.fn(), onWidthChange: vi.fn(), onActivate: vi.fn(), onClose: vi.fn(),
        onImportSource: vi.fn(), onPreviewPrefabPackage: vi.fn(), onOpenDialog: vi.fn(), onError: vi.fn(), onPathsChanged: vi.fn(),
        onPathsRemoved: vi.fn(), onOpenProject: vi.fn(),
      }));
      await Promise.resolve();
    });
    expect(listMaps).not.toHaveBeenCalled();
    expect(holder.querySelector(".workspace-tree")).toBeNull();
    expect(holder.textContent).toContain("系统文件选择器");
    expect(holder.textContent).toContain("不会覆盖原文件或自动保存");
  });

  it("removes directory settings and labels save as download in picker mode", () => {
    installCapabilities({ coarsePointer: true, noHover: true });
    const holder = mount(createElement("div", null,
      createElement(TopToolbar, {
        phase: "ready", hasScene: true, mapSettingsOpen: false, navmeshAvailable: false,
        navmeshVisible: false, gridVisible: false, temporaryVisibility: { selectedCount: 0, selectionHidden: false, hiddenCount: 0 }, editing: false,
        editDirty: true, canOverwrite: false, tool: "select", canUndo: false, canRedo: false,
        undoLabel: null, redoLabel: null, onOpen: vi.fn(), onMapSettings: vi.fn(), onRefresh: vi.fn(),
        onHome: vi.fn(), onToggleNavmesh: vi.fn(), onToggleGrid: vi.fn(), onToggleTemporaryVisibility: vi.fn(),
        onToggleEditing: vi.fn(), onTool: vi.fn(), onUndo: vi.fn(), onRedo: vi.fn(), onSave: vi.fn(),
      }),
      createElement(SettingsDialog, {
        open: true, settings: DEFAULT_SETTINGS, busy: false, fileSystemSupported: false,
        librariesMissing: [], onPatch: vi.fn(), onReset: vi.fn(), onClose: vi.fn(), onRootsChanged: vi.fn(),
      }),
    ));
    const titles = [...holder.querySelectorAll<HTMLElement>(".top-toolbar [title]")].map((item) => item.title);
    expect(titles).toContain("打开项目");
    expect(titles.some((title) => title.includes("另存或下载 .cugc 项目副本"))).toBe(true);
    expect(titles).not.toContain("刷新目录");
    expect([...holder.querySelectorAll(".settings-nav button")].map((button) => button.textContent)).not.toContain("地图目录");
  });
});
