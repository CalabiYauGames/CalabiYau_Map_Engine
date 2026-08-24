import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INPUT_INTERFACE_QUERIES } from "../ui/inputInterface";
import {
  MobileFullscreenGuide,
  isAppFullscreen,
  isMobileDevice,
  resolveMobileDevice,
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

function installNavigator(options: {
  mobile?: boolean;
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
} = {}): void {
  replaceProperty(navigator, "userAgentData", options.mobile === undefined ? undefined : { mobile: options.mobile });
  replaceProperty(navigator, "userAgent", options.userAgent ?? "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36");
  replaceProperty(navigator, "platform", options.platform ?? "Linux armv8l");
  replaceProperty(navigator, "maxTouchPoints", options.maxTouchPoints ?? 5);
}

function installDesktopNavigator(options: { maxTouchPoints?: number } = {}): void {
  installNavigator({
    mobile: false,
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36",
    platform: "Win32",
    maxTouchPoints: options.maxTouchPoints ?? 0,
  });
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
    expect(resolveMobileFullscreenGuideState({ mobile: false, fullscreen: false, portrait: true })).toBe("hidden");
    expect(resolveMobileFullscreenGuideState({ mobile: true, fullscreen: false, portrait: true })).toBe("rotate-and-fullscreen");
    expect(resolveMobileFullscreenGuideState({ mobile: true, fullscreen: false, portrait: false })).toBe("enter-fullscreen");
    expect(resolveMobileFullscreenGuideState({ mobile: true, fullscreen: true, portrait: true })).toBe("rotate-only");
    expect(resolveMobileFullscreenGuideState({ mobile: true, fullscreen: true, portrait: false })).toBe("hidden");
  });

  it("recognises handset identity without mistaking touch-screen PCs for phones", () => {
    expect(resolveMobileDevice({
      userAgentDataMobile: true,
      userAgent: "reduced Chromium UA",
      platform: "Linux",
      maxTouchPoints: 5,
    })).toBe(true);
    expect(resolveMobileDevice({
      userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148",
      platform: "iPhone",
      maxTouchPoints: 5,
    })).toBe(true);
    expect(resolveMobileDevice({
      userAgentDataMobile: false,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      platform: "Win32",
      maxTouchPoints: 10,
    })).toBe(false);
    expect(resolveMobileDevice({
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15)",
      platform: "MacIntel",
      maxTouchPoints: 5,
    })).toBe(true);
    expect(resolveMobileDevice({
      userAgentDataMobile: false,
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      platform: "Linux armv8l",
      maxTouchPoints: 5,
      coarsePointer: true,
      noHover: true,
      screenWidth: 412,
      screenHeight: 915,
    })).toBe(true);
    expect(resolveMobileDevice({
      userAgentDataMobile: false,
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      platform: "Win32",
      maxTouchPoints: 10,
      coarsePointer: true,
      noHover: true,
      screenWidth: 540,
      screenHeight: 960,
    })).toBe(false);
    expect(resolveMobileDevice({
      userAgentDataMobile: false,
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      platform: "Linux armv8l",
      maxTouchPoints: 5,
      coarsePointer: true,
      noHover: true,
      screenWidth: 600,
      screenHeight: 960,
    })).toBe(true);
    expect(resolveMobileDevice({
      userAgentDataMobile: false,
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36",
      platform: "Linux armv8l",
      maxTouchPoints: 5,
      coarsePointer: true,
      noHover: true,
      screenWidth: 601,
      screenHeight: 960,
    })).toBe(false);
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
    // Some real phones report auxiliary mouse/stylus capabilities. Device
    // identity must keep the guide visible regardless of those media values.
    installNavigator();
    const media = installMedia({ portrait: true, anyFinePointer: true, anyHover: true });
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

  it("stays hidden on touch-screen PCs and exposes a truthful fallback without the API", () => {
    installDesktopNavigator({ maxTouchPoints: 10 });
    installMedia({ portrait: true });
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

    installNavigator();
    installMedia({ portrait: true, anyFinePointer: true });
    const phone = mount();
    expect(phone.textContent).toContain("请先横置手机");
    expect(phone.textContent).toContain("浏览器的页面菜单");
    expect(phone.querySelector("button")).toBeNull();
  });

  it("turns a rejected fullscreen request into an actionable browser fallback", async () => {
    installNavigator();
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
    installNavigator();
    const media = installMedia({ portrait: false, standalone: true });
    replaceProperty(document.documentElement, "requestFullscreen", vi.fn());
    const holder = mount();
    expect(holder.textContent).toBe("");

    act(() => media.get(PORTRAIT)?.setMatches(true));
    expect(holder.textContent).toContain("请将手机旋转为横屏");
    expect(holder.querySelector("button")).toBeNull();
  });

  it("reads Chromium's mobile client hint when its reduced UA has no phone token", () => {
    installNavigator({ mobile: true, userAgent: "Mozilla/5.0 AppleWebKit/537.36 Chrome/140 Safari/537.36" });
    installMedia({ portrait: false, anyFinePointer: true, anyHover: true });
    replaceProperty(document.documentElement, "requestFullscreen", vi.fn());
    expect(isMobileDevice()).toBe(true);

    const holder = mount();
    expect(holder.textContent).toContain("建议进入全屏");
  });
});
