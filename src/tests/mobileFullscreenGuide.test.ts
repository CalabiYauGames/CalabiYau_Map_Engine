import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INPUT_INTERFACE_QUERIES } from "../ui/inputInterface";
import {
  MobileFullscreenGuide,
  isAppFullscreen,
  resolveMobileFullscreenGuideState,
} from "../ui/MobileFullscreenGuide";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PORTRAIT = "(orientation: portrait)";
const DISPLAY_FULLSCREEN = "(display-mode: fullscreen)";
const DISPLAY_STANDALONE = "(display-mode: standalone)";

class FakeMediaQueryList extends EventTarget {
  onchange: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null = null;

  constructor(readonly media: string, public matches: boolean) { super(); }

  setMatches(matches: boolean, notify = true): void {
    this.matches = matches;
    if (notify) this.dispatchEvent(new Event("change"));
  }

  addListener(listener: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null): void {
    if (listener) this.addEventListener("change", listener as EventListener);
  }

  removeListener(listener: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null): void {
    if (listener) this.removeEventListener("change", listener as EventListener);
  }
}

const roots: Root[] = [];
const restores: (() => void)[] = [];

function replaceProperty(target: object, property: PropertyKey, value: unknown): void {
  const descriptor = Object.getOwnPropertyDescriptor(target, property);
  Object.defineProperty(target, property, { configurable: true, writable: true, value });
  restores.push(() => {
    if (descriptor) Object.defineProperty(target, property, descriptor);
    else Reflect.deleteProperty(target, property);
  });
}

function installMedia(options: {
  portrait?: boolean;
  displayFullscreen?: boolean;
  standalone?: boolean;
  anyFinePointer?: boolean;
  anyHover?: boolean;
} = {}): Map<string, FakeMediaQueryList> {
  const queries = new Map<string, FakeMediaQueryList>([
    [INPUT_INTERFACE_QUERIES.coarsePointer, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.coarsePointer, true)],
    [INPUT_INTERFACE_QUERIES.noHover, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.noHover, true)],
    [INPUT_INTERFACE_QUERIES.anyFinePointer, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.anyFinePointer, options.anyFinePointer ?? false)],
    [INPUT_INTERFACE_QUERIES.anyHover, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.anyHover, options.anyHover ?? false)],
    [PORTRAIT, new FakeMediaQueryList(PORTRAIT, options.portrait ?? true)],
    [DISPLAY_FULLSCREEN, new FakeMediaQueryList(DISPLAY_FULLSCREEN, options.displayFullscreen ?? false)],
    [DISPLAY_STANDALONE, new FakeMediaQueryList(DISPLAY_STANDALONE, options.standalone ?? false)],
  ]);
  replaceProperty(window, "matchMedia", (query: string) => queries.get(query) ?? new FakeMediaQueryList(query, false));
  return queries;
}

function mount(): HTMLElement {
  const holder = document.createElement("div");
  document.body.append(holder);
  const root = createRoot(holder);
  roots.push(root);
  act(() => root.render(createElement(MobileFullscreenGuide)));
  return holder;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  while (restores.length) restores.pop()?.();
});

describe("mobile fullscreen guide state", () => {
  it("covers every desktop, fullscreen, and orientation combination", () => {
    expect(resolveMobileFullscreenGuideState({ inputMode: "desktop", fullscreen: false, portrait: true })).toBe("hidden");
    expect(resolveMobileFullscreenGuideState({ inputMode: "touch", fullscreen: false, portrait: true })).toBe("rotate-and-fullscreen");
    expect(resolveMobileFullscreenGuideState({ inputMode: "touch", fullscreen: false, portrait: false })).toBe("enter-fullscreen");
    expect(resolveMobileFullscreenGuideState({ inputMode: "touch", fullscreen: true, portrait: true })).toBe("rotate-only");
    expect(resolveMobileFullscreenGuideState({ inputMode: "touch", fullscreen: true, portrait: false })).toBe("hidden");
  });

  it("treats browser fullscreen, standalone display mode, and iOS standalone as fullscreen", () => {
    installMedia({ displayFullscreen: true });
    expect(isAppFullscreen()).toBe(true);

    installMedia({ standalone: true });
    expect(isAppFullscreen()).toBe(true);

    installMedia();
    replaceProperty(navigator, "standalone", true);
    expect(isAppFullscreen()).toBe(true);
  });
});

describe("mobile fullscreen guide UI", () => {
  it("requests fullscreen directly, locks orientation separately, and follows live state changes", async () => {
    const media = installMedia({ portrait: true });
    const fullscreenRequest = vi.fn().mockResolvedValue(undefined);
    const orientationLock = vi.fn().mockRejectedValue(new Error("unsupported lock"));
    replaceProperty(document.documentElement, "requestFullscreen", fullscreenRequest);
    replaceProperty(screen, "orientation", {
      lock: orientationLock,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    replaceProperty(document, "fullscreenElement", null);
    const holder = mount();

    expect(holder.textContent).toContain("建议横屏并全屏使用");
    const requestButton = holder.querySelector("button") as HTMLButtonElement;
    act(() => requestButton.click());
    expect(fullscreenRequest).toHaveBeenCalledOnce();
    await act(async () => { await Promise.resolve(); });
    expect(orientationLock).toHaveBeenCalledWith("landscape");

    replaceProperty(document, "fullscreenElement", document.documentElement);
    act(() => document.dispatchEvent(new Event("fullscreenchange")));
    expect(holder.textContent).toContain("请将手机旋转为横屏");
    expect(holder.querySelector("button")).toBeNull();

    act(() => media.get(PORTRAIT)?.setMatches(false));
    expect(holder.textContent).toBe("");

    replaceProperty(document, "fullscreenElement", null);
    act(() => document.dispatchEvent(new Event("fullscreenchange")));
    expect(holder.textContent).toContain("建议进入全屏");
    expect(holder.querySelector("button")?.textContent).toContain("进入全屏");

    // A viewport event is also sufficient when a WebView fails to emit a media change.
    act(() => {
      media.get(PORTRAIT)?.setMatches(true, false);
      window.dispatchEvent(new Event("resize"));
    });
    expect(holder.textContent).toContain("建议横屏并全屏使用");
  });

  it("stays hidden on hybrid desktops and exposes a truthful fallback without the API", () => {
    installMedia({ portrait: true, anyFinePointer: true });
    replaceProperty(document.documentElement, "requestFullscreen", undefined);
    replaceProperty(document.documentElement, "webkitRequestFullscreen", undefined);
    const hybrid = mount();
    expect(hybrid.textContent).toBe("");
    const touch = new Event("pointerdown", { bubbles: true });
    Object.defineProperty(touch, "pointerType", { value: "touch" });
    act(() => window.dispatchEvent(touch));
    expect(hybrid.textContent).toBe("");
    act(() => roots.pop()?.unmount());
    hybrid.remove();

    installMedia({ portrait: true });
    const phone = mount();
    expect(phone.textContent).toContain("请先横置手机");
    expect(phone.textContent).toContain("浏览器的页面菜单");
    expect(phone.querySelector("button")).toBeNull();
  });

  it("turns a rejected fullscreen request into an actionable browser fallback", async () => {
    installMedia({ portrait: false });
    replaceProperty(document.documentElement, "requestFullscreen", vi.fn().mockRejectedValue(new Error("denied")));
    const holder = mount();
    const button = holder.querySelector("button") as HTMLButtonElement;
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(holder.textContent).toContain("浏览器拒绝进入全屏");
    expect(holder.textContent).toContain("隐藏工具栏");
  });

  it("hides immediately in standalone landscape and shows rotate-only in standalone portrait", () => {
    const media = installMedia({ portrait: false, standalone: true });
    replaceProperty(document.documentElement, "requestFullscreen", vi.fn());
    const holder = mount();
    expect(holder.textContent).toBe("");

    act(() => media.get(PORTRAIT)?.setMatches(true));
    expect(holder.textContent).toContain("请将手机旋转为横屏");
    expect(holder.querySelector("button")).toBeNull();
  });
});
