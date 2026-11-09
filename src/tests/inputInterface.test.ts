import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INPUT_INTERFACE_QUERIES,
  resolveInputInterfaceMode,
  useInputInterfaceMode,
} from "../ui/inputInterface";
import { contextualShortcuts, shortcutSections, type ShortcutContext } from "../ui/shortcuts";
import { DEFAULT_SHORTCUT_BINDINGS } from "../state/shortcutStore";
import { ContextShortcutHints } from "../ui/ContextShortcutHints";
import { KeyboardHelpDialog } from "../ui/KeyboardHelpDialog";
import { TopToolbar } from "../ui/TopToolbar";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeMediaQueryList extends EventTarget {
  onchange: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null = null;

  constructor(readonly media: string, public matches: boolean) { super(); }

  setMatches(matches: boolean): void {
    if (this.matches === matches) return;
    this.matches = matches;
    this.dispatchEvent(new Event("change"));
  }

  addListener(listener: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null): void {
    if (listener) this.addEventListener("change", listener as EventListener);
  }

  removeListener(listener: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null): void {
    if (listener) this.removeEventListener("change", listener as EventListener);
  }

  dispatchEvent(event: Event): boolean {
    const dispatched = super.dispatchEvent(event);
    this.onchange?.call(this as unknown as MediaQueryList, event as MediaQueryListEvent);
    return dispatched;
  }
}

const roots: Root[] = [];
let restoreMatchMedia: (() => void) | null = null;

function installMedia(signals: {
  coarsePointer?: boolean;
  noHover?: boolean;
  anyFinePointer?: boolean;
  anyHover?: boolean;
}): Map<string, FakeMediaQueryList> {
  restoreMatchMedia?.();
  const descriptor = Object.getOwnPropertyDescriptor(window, "matchMedia");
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
  restoreMatchMedia = () => {
    if (descriptor) Object.defineProperty(window, "matchMedia", descriptor);
    else Reflect.deleteProperty(window, "matchMedia");
    restoreMatchMedia = null;
  };
  return values;
}

function mount(node: React.ReactNode): HTMLElement {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(node));
  return holder;
}

function pointerDown(pointerType: string): Event {
  const event = new Event("pointerdown", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "pointerType", { value: pointerType });
  return event;
}

const shortcutContext: ShortcutContext = {
  hasScene: true,
  editing: true,
  tool: "paint",
  selectionCount: 0,
  viewerSelection: false,
  hasRegion: false,
  dragKind: null,
  awaitingRegionPoint: false,
  pasting: false,
  hasClipboard: false,
  prefabPlacement: false,
  pendingPair: false,
  connecting: false,
  canUndo: false,
  canRedo: false,
  objectDrillAvailable: false,
  canOpenSelectionParameters: false,
  canOpenTowerModuleSettings: false,
};

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  restoreMatchMedia?.();
});

describe("input interface mode", () => {
  it("keeps hybrid and fine-pointer computers on desktop without using viewport width", () => {
    expect(resolveInputInterfaceMode({
      coarsePointer: true,
      noHover: true,
      anyFinePointer: true,
      anyHover: false,
    })).toBe("desktop");
    expect(resolveInputInterfaceMode({
      coarsePointer: true,
      noHover: true,
      anyFinePointer: false,
      anyHover: true,
    })).toBe("desktop");
    expect(resolveInputInterfaceMode({
      coarsePointer: true,
      noHover: true,
      anyFinePointer: false,
      anyHover: false,
    })).toBe("touch");
  });

  it("reacts to capabilities and real input while ignoring touch compatibility mouse input", () => {
    const media = installMedia({ coarsePointer: true, noHover: true });
    function Probe() {
      return createElement("output", null, useInputInterfaceMode());
    }
    const holder = mount(createElement(Probe));
    expect(holder.textContent).toBe("touch");

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })));
    expect(holder.textContent).toBe("desktop");
    act(() => window.dispatchEvent(pointerDown("touch")));
    expect(holder.textContent).toBe("touch");
    act(() => window.dispatchEvent(pointerDown("mouse")));
    expect(holder.textContent).toBe("touch");
    act(() => window.dispatchEvent(new WheelEvent("wheel", { deltaY: 1, bubbles: true })));
    expect(holder.textContent).toBe("desktop");

    act(() => {
      window.dispatchEvent(pointerDown("touch"));
      media.get(INPUT_INTERFACE_QUERIES.anyFinePointer)?.setMatches(true);
    });
    expect(holder.textContent).toBe("desktop");
    // A hybrid defaults to desktop but follows the input the person actually uses.
    act(() => window.dispatchEvent(pointerDown("touch")));
    expect(holder.textContent).toBe("touch");
  });
});

describe("desktop and touch instruction separation", () => {
  it("never mixes desktop and touch labels in a reference or contextual hint", () => {
    const desktop = shortcutSections(DEFAULT_SHORTCUT_BINDINGS, "desktop").flatMap((section) => section.entries);
    const touch = shortcutSections(DEFAULT_SHORTCUT_BINDINGS, "touch").flatMap((section) => section.entries);
    expect(desktop.flatMap((entry) => entry.keys).join(" ")).not.toMatch(/单指|双指|轻触/);
    expect(touch.flatMap((entry) => entry.keys).join(" ")).not.toMatch(/Ctrl|Shift|Alt|F\d|Esc|左键|右键|中键|滚轮/);
    expect(touch.every((entry) => entry.command === undefined)).toBe(true);

    const desktopContext = contextualShortcuts(shortcutContext, DEFAULT_SHORTCUT_BINDINGS, "desktop");
    const touchContext = contextualShortcuts(shortcutContext, DEFAULT_SHORTCUT_BINDINGS, "touch");
    expect(desktopContext.flatMap((entry) => entry.keys).join(" ")).not.toMatch(/单指|双指|轻触/);
    expect(touchContext.flatMap((entry) => entry.keys).join(" ")).not.toMatch(/Ctrl|Shift|Alt|F\d|Esc|左键|右键|中键|滚轮/);
    expect(touchContext[0]?.action).not.toContain("Ctrl");
  });

  it("renders touch help without a keyboard label, binding editor, or mixed toolbar titles", () => {
    installMedia({ coarsePointer: true, noHover: true });
    const sections = shortcutSections(DEFAULT_SHORTCUT_BINDINGS, "touch");
    const holder = mount(createElement("div", null,
      createElement(ContextShortcutHints, {
        items: contextualShortcuts(shortcutContext, DEFAULT_SHORTCUT_BINDINGS, "touch"),
        onOpen: vi.fn(),
      }),
      createElement(KeyboardHelpDialog, { open: true, sections, onClose: vi.fn() }),
      createElement(TopToolbar, {
        phase: "ready",
        hasScene: true,
        mapSettingsOpen: false,
        navmeshAvailable: true,
        navmeshVisible: false,
        gridVisible: false,
        temporaryVisibility: { selectedCount: 0, selectionHidden: false, hiddenCount: 0 },
        editing: true,
        editDirty: true,
        tool: "select",
        canUndo: true,
        canRedo: true,
        undoLabel: null,
        redoLabel: null,
        onOpen: vi.fn(),
        onMapSettings: vi.fn(),
        onRefresh: vi.fn(),
        onHome: vi.fn(),
        onToggleNavmesh: vi.fn(),
        onToggleGrid: vi.fn(),
        onToggleTemporaryVisibility: vi.fn(),
        onToggleEditing: vi.fn(),
        onTool: vi.fn(),
        onUndo: vi.fn(),
        onRedo: vi.fn(),
        onSave: vi.fn(),
      }),
    ));

    expect(holder.querySelector(".shortcut-help-title")?.textContent).toContain("触控操作");
    expect(holder.textContent).not.toContain("编辑键位");
    expect(holder.querySelector(".viewport-shortcut-help kbd")).toBeNull();
    const titles = [...holder.querySelectorAll<HTMLElement>(".top-toolbar [title]")]
      .map((element) => element.title).join(" ");
    expect(titles).toContain("单指轻触");
    expect(titles).not.toMatch(/Ctrl|F1|Home|左键|中键/);
  });
});
