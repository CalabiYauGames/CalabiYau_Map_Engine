import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceDirectoryListing, SourceListResponse, SourceRoot } from "../api/contracts";
import { listMapDirectory, listMaps } from "../api/listMaps";
import { WorkspacePanel } from "../ui/WorkspacePanel";
import { rootPathKey } from "../ui/workspace/sourceTree";
import { useShortcutStore } from "../state/shortcutStore";

vi.mock("../api/listMaps", () => ({
  listMaps: vi.fn(),
  listMapDirectory: vi.fn(),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Root[] = [];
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
  vi.mocked(listMaps).mockResolvedValue(ROOTS);
  vi.mocked(listMapDirectory).mockResolvedValue(LISTING);
});

afterEach(() => {
  while (mounted.length) act(() => mounted.pop()?.unmount());
  document.body.replaceChildren();
  useShortcutStore.getState().resetAll();
  localStorage.clear();
  vi.clearAllMocks();
});

async function mountPanel(): Promise<HTMLElement> {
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
      onImportSource: vi.fn(),
      onOpenDialog: vi.fn(),
      onError: vi.fn(),
      onPathsChanged: vi.fn(),
      onPathsRemoved: vi.fn(),
      onOpenProject: vi.fn(),
    }));
    await Promise.resolve();
    await Promise.resolve();
  });
  return holder;
}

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
});
