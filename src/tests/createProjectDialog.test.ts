import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceDirectoryListing, SourceListResponse } from "../api/contracts";
import { DEFAULT_MAP_SETTINGS } from "../tools/mapSettings";
import { CreateProjectDialog } from "../ui/CreateProjectDialog";
import { INPUT_INTERFACE_QUERIES } from "../ui/inputInterface";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeMediaQueryList extends EventTarget {
  onchange: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null = null;
  constructor(readonly media: string, readonly matches: boolean) { super(); }
}

const ROOT_DIRECTORY = {
  directoryId: "R::projects",
  rootId: "R",
  name: "projects",
  relativePath: "projects",
  parentDirectoryId: "R::",
  isRoot: false,
} as const;

function directoryListing(existing: string[] = []): SourceDirectoryListing {
  return {
    directory: "projects",
    truncated: false,
    directories: [],
    breadcrumbs: [{
      directoryId: "R::",
      rootId: "R",
      name: "Maps",
      relativePath: "",
      parentDirectoryId: null,
      isRoot: true,
    }, ROOT_DIRECTORY],
    currentDirectory: ROOT_DIRECTORY,
    sources: existing.map((name) => ({
      sourceId: `R::projects/${name}`,
      name,
      fileKind: "cugc" as const,
      relativePath: `projects/${name}`,
      directoryId: ROOT_DIRECTORY.directoryId,
      size: 10,
      modifiedAt: "2026-08-26T00:00:00.000Z",
    })),
    summary: { directoryCount: 0, sourceCount: existing.length },
  };
}

const ROOTS: SourceListResponse = {
  directory: "",
  truncated: false,
  sources: [],
  directories: [],
  breadcrumbs: [],
  summary: { directoryCount: 0, sourceCount: 0 },
  available: true,
  roots: [{
    rootId: "R",
    directoryId: "R::",
    directory: "Maps",
    name: "Maps",
    available: true,
    isDefault: true,
  }],
};

const mounted: Root[] = [];
let restoreMatchMedia: (() => void) | null = null;
let restoreDirectoryPicker: (() => void) | null = null;

function installFileMode(directoryAccess: boolean): void {
  const matchMediaDescriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
  const pickerDescriptor = Object.getOwnPropertyDescriptor(window, "showDirectoryPicker");
  const media = new Map<string, FakeMediaQueryList>([
    [INPUT_INTERFACE_QUERIES.anyFinePointer, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.anyFinePointer, true)],
    [INPUT_INTERFACE_QUERIES.anyHover, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.anyHover, true)],
    [INPUT_INTERFACE_QUERIES.coarsePointer, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.coarsePointer, false)],
    [INPUT_INTERFACE_QUERIES.noHover, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.noHover, false)],
  ]);
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => media.get(query) ?? new FakeMediaQueryList(query, false),
  });
  if (directoryAccess) {
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: vi.fn() });
  } else {
    Reflect.deleteProperty(window, "showDirectoryPicker");
  }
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

function mount(overrides: Partial<React.ComponentProps<typeof CreateProjectDialog>> = {}): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  mounted.push(root);
  act(() => root.render(createElement(CreateProjectDialog, {
    open: true,
    listing: directoryListing(),
    currentDirectoryId: ROOT_DIRECTORY.directoryId,
    initialSettings: DEFAULT_MAP_SETTINGS,
    busy: false,
    onClose: vi.fn(),
    onRefresh: vi.fn(),
    onBrowseDirectory: vi.fn(),
    onBrowseRoots: vi.fn(),
    onAddRoot: vi.fn(async () => undefined),
    onSubmit: vi.fn(async () => true),
    ...overrides,
  })));
  return holder;
}

function button(holder: HTMLElement, text: string): HTMLButtonElement {
  const found = [...holder.querySelectorAll<HTMLButtonElement>("button")]
    .find((candidate) => candidate.textContent?.includes(text));
  if (!found) throw new Error(`Missing button: ${text}`);
  return found;
}

beforeEach(() => installFileMode(true));

afterEach(() => {
  while (mounted.length) act(() => mounted.pop()?.unmount());
  document.body.replaceChildren();
  restoreMatchMedia?.();
  restoreDirectoryPicker?.();
  vi.clearAllMocks();
});

describe("CreateProjectDialog", () => {
  it("requires a concrete directory before exposing the creation parameters", () => {
    const onBrowseDirectory = vi.fn();
    const holder = mount({ listing: ROOTS, currentDirectoryId: null, onBrowseDirectory });
    expect(holder.textContent).toContain("先设定项目位置");
    expect(holder.textContent).not.toContain("玩法模式");
    expect(button(holder, "下一步").disabled).toBe(true);

    act(() => button(holder, "Maps").click());
    expect(onBrowseDirectory).toHaveBeenCalledWith("R::");
  });

  it("does not reuse the clicked Next button as the new form's submit button", () => {
    const onSubmit = vi.fn(async () => true);
    const holder = mount({ onSubmit });
    const next = button(holder, "下一步");
    act(() => next.click());

    expect(button(holder, "创建并打开")).not.toBe(next);
    expect(next.type).toBe("button");
    expect(next.isConnected).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(holder.querySelector<HTMLInputElement>('input[type="text"]')?.disabled).toBe(false);
  });

  it("submits the selected location and all edited map parameters", async () => {
    const onSubmit = vi.fn(async () => true);
    const holder = mount({ onSubmit });
    act(() => button(holder, "下一步").click());

    expect(holder.textContent).toContain("设定地图参数");
    expect(holder.textContent).toContain("Maps / projects / 我的地图.cugc");
    const name = holder.querySelector<HTMLInputElement>('input[type="text"]');
    const selects = [...holder.querySelectorAll<HTMLSelectElement>("select")];
    act(() => {
      if (name) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(name, "新地图");
        name.dispatchEvent(new Event("input", { bubbles: true }));
      }
      selects[0].value = "2";
      selects[0].dispatchEvent(new Event("change", { bubbles: true }));
      selects[1].value = "1";
      selects[1].dispatchEvent(new Event("change", { bubbles: true }));
      selects[2].value = "2";
      selects[2].dispatchEvent(new Event("change", { bubbles: true }));
      selects[3].value = "0";
      selects[3].dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => button(holder, "创建并打开").click());

    expect(onSubmit).toHaveBeenCalledWith(
      { directoryId: ROOT_DIRECTORY.directoryId, label: "Maps / projects" },
      {
        mapName: "新地图",
        gameMode: 2,
        mapSize: 1,
        groundNameIndex: 2,
        skyLevelNameIndex: 0,
      },
    );
  });

  it("blocks a case-insensitive .cugc name collision in the selected folder", () => {
    const holder = mount({ listing: directoryListing(["我的地图.CUGC"]) });
    act(() => button(holder, "下一步").click());
    expect(holder.textContent).toContain("当前位置已存在");
    expect(button(holder, "创建并打开").disabled).toBe(true);
  });

  it("uses an explicit browser-download location when directory handles are unavailable", () => {
    restoreMatchMedia?.();
    restoreDirectoryPicker?.();
    installFileMode(false);
    const holder = mount({ listing: null, currentDirectoryId: null });
    expect(holder.textContent).toContain("浏览器下载位置");
    expect(holder.textContent).toContain("确认创建后");
    expect(button(holder, "下一步").disabled).toBe(false);
  });
});
