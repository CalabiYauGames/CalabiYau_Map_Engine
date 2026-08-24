import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { INPUT_INTERFACE_QUERIES } from "../ui/inputInterface";
import { MobileFullscreenGuide } from "../ui/MobileFullscreenGuide";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PORTRAIT = "(orientation: portrait)";
const DISPLAY_FULLSCREEN = "(display-mode: fullscreen)";
const DISPLAY_STANDALONE = "(display-mode: standalone)";

class FakeMediaQueryList extends EventTarget {
  onchange: ((this: MediaQueryList, ev: MediaQueryListEvent) => unknown) | null = null;

  constructor(readonly media: string, public matches: boolean) { super(); }

  setMatches(matches: boolean): void {
    if (this.matches === matches) return;
    this.matches = matches;
    this.dispatchEvent(new Event("change"));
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
  coarsePointer?: boolean;
  noHover?: boolean;
  anyFinePointer?: boolean;
  anyHover?: boolean;
} = {}): Map<string, FakeMediaQueryList> {
  const queries = new Map<string, FakeMediaQueryList>([
    [INPUT_INTERFACE_QUERIES.coarsePointer, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.coarsePointer, options.coarsePointer ?? true)],
    [INPUT_INTERFACE_QUERIES.noHover, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.noHover, options.noHover ?? true)],
    [INPUT_INTERFACE_QUERIES.anyFinePointer, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.anyFinePointer, options.anyFinePointer ?? false)],
    [INPUT_INTERFACE_QUERIES.anyHover, new FakeMediaQueryList(INPUT_INTERFACE_QUERIES.anyHover, options.anyHover ?? false)],
    [PORTRAIT, new FakeMediaQueryList(PORTRAIT, options.portrait ?? false)],
    [DISPLAY_FULLSCREEN, new FakeMediaQueryList(DISPLAY_FULLSCREEN, options.displayFullscreen ?? false)],
    [DISPLAY_STANDALONE, new FakeMediaQueryList(DISPLAY_STANDALONE, false)],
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

describe("mobile fullscreen guide device detection", () => {
  it("keeps guiding a phone whose browser also reports an auxiliary fine pointer", () => {
    const media = installMedia({ anyFinePointer: true, anyHover: true });
    replaceProperty(navigator, "userAgent", "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 Chrome/126 Mobile Safari/537.36");
    replaceProperty(document.documentElement, "requestFullscreen", undefined);
    replaceProperty(document.documentElement, "webkitRequestFullscreen", undefined);
    replaceProperty(document, "fullscreenElement", null);
    const holder = mount();

    expect(holder.textContent).toContain("建议进入全屏");
    expect(holder.textContent).toContain("浏览器的页面菜单");
    expect(holder.querySelector("button")).toBeNull();

    act(() => media.get(DISPLAY_FULLSCREEN)?.setMatches(true));
    expect(holder.textContent).toBe("");

    // Leaving fullscreen is a new unmet presentation state and must guide the
    // phone again; the initial prompt is not a once-per-session dismissal.
    act(() => media.get(DISPLAY_FULLSCREEN)?.setMatches(false));
    expect(holder.textContent).toContain("建议进入全屏");
  });

  it("uses UA Client Hints when a mobile browser freezes its legacy user agent", () => {
    installMedia({ portrait: true, anyFinePointer: true, anyHover: true });
    replaceProperty(navigator, "userAgent", "Mozilla/5.0 AppleWebKit/537.36 Chrome/126 Safari/537.36");
    replaceProperty(navigator, "userAgentData", { mobile: true, platform: "Android" });
    replaceProperty(document, "fullscreenElement", document.documentElement);
    const holder = mount();

    expect(holder.textContent).toContain("请将手机旋转为横屏");
    expect(holder.querySelector("button")).toBeNull();
  });

  it("does not prompt a large touch-only Windows computer", () => {
    installMedia({ coarsePointer: true, noHover: true, anyFinePointer: false, anyHover: false });
    replaceProperty(navigator, "userAgent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36");
    replaceProperty(navigator, "userAgentData", { mobile: false, platform: "Windows" });
    replaceProperty(screen, "width", 1920);
    replaceProperty(screen, "height", 1080);
    replaceProperty(document, "fullscreenElement", null);
    const holder = mount();

    expect(holder.textContent).toBe("");
  });
});
