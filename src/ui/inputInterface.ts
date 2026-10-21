// 中文：输入词汇（桌面/触控）判定与订阅：按设备能力而非屏幕宽度，并跟踪最近一次输入。
import { useSyncExternalStore } from "react";

/** The input vocabulary the interface should describe, not a device brand. */
export type InputInterfaceMode = "desktop" | "touch";

export interface InputInterfaceSignals {
  /** The primary pointing device cannot target individual pixels reliably. */
  coarsePointer: boolean;
  /** The primary pointing device cannot hover. */
  noHover: boolean;
  /** A hybrid machine exposes a mouse, trackpad or precise stylus as well. */
  anyFinePointer: boolean;
  /** A hybrid machine has at least one input capable of hovering. */
  anyHover: boolean;
}

export const INPUT_INTERFACE_QUERIES = {
  coarsePointer: "(pointer: coarse)",
  noHover: "(hover: none)",
  anyFinePointer: "(any-pointer: fine)",
  anyHover: "(any-hover: hover)",
} as const;

const COMPATIBILITY_MOUSE_WINDOW_MS = 900;

/**
 * Choose the default vocabulary from active input capabilities. Viewport width
 * is deliberately absent: it controls layout, not whether a narrow desktop is
 * suddenly described as a phone. `navigator.maxTouchPoints` is absent too, so
 * a touch-screen PC with a mouse or trackpad remains desktop by default.
 */
export function resolveInputInterfaceMode(signals: InputInterfaceSignals): InputInterfaceMode {
  return signals.coarsePointer
    && signals.noHover
    && !signals.anyFinePointer
    && !signals.anyHover
    ? "touch"
    : "desktop";
}

function mediaMatches(query: string): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia(query).matches;
}

/** Read the live browser capabilities. Exported so state tests need no UA spoofing. */
export function defaultInputInterfaceMode(): InputInterfaceMode {
  return resolveInputInterfaceMode({
    coarsePointer: mediaMatches(INPUT_INTERFACE_QUERIES.coarsePointer),
    noHover: mediaMatches(INPUT_INTERFACE_QUERIES.noHover),
    anyFinePointer: mediaMatches(INPUT_INTERFACE_QUERIES.anyFinePointer),
    anyHover: mediaMatches(INPUT_INTERFACE_QUERIES.anyHover),
  });
}

let observedMode: InputInterfaceMode | null = null;
let lastTouchPointerAt = Number.NEGATIVE_INFINITY;
let publishedMode: InputInterfaceMode = defaultInputInterfaceMode();
let cleanupBrowserListeners: (() => void) | null = null;
const subscribers = new Set<() => void>();

export function currentInputInterfaceMode(): InputInterfaceMode {
  return observedMode ?? defaultInputInterfaceMode();
}

function publishIfChanged(): void {
  const next = currentInputInterfaceMode();
  if (next === publishedMode) return;
  publishedMode = next;
  for (const subscriber of subscribers) subscriber();
}

function observe(mode: InputInterfaceMode): void {
  observedMode = mode;
  publishIfChanged();
}

function installBrowserListeners(): () => void {
  if (typeof window === "undefined") return () => undefined;
  const media = typeof window.matchMedia === "function"
    ? Object.values(INPUT_INTERFACE_QUERIES).map((query) => window.matchMedia(query))
    : [];
  const onCapabilitiesChanged = (): void => {
    observedMode = null;
    publishIfChanged();
  };
  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "touch") {
      lastTouchPointerAt = event.timeStamp;
      observe("touch");
      return;
    }
    if (event.pointerType === "mouse") {
      // Touch compatibility mouse events can immediately follow pointerdown.
      // They must not flip the vocabulary back before the resulting tap lands.
      // 中文：触屏后紧跟的兼容鼠标事件在 900ms 内忽略，避免提示闪回桌面模式。
      if (event.timeStamp - lastTouchPointerAt <= COMPATIBILITY_MOUSE_WINDOW_MS) return;
      observe("desktop");
    }
  };
  const onKeyboardInput = (): void => observe("desktop");
  const onWheel = (): void => observe("desktop");
  for (const query of media) query.addEventListener?.("change", onCapabilitiesChanged);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("keydown", onKeyboardInput, true);
  window.addEventListener("wheel", onWheel, { capture: true, passive: true });
  return () => {
    for (const query of media) query.removeEventListener?.("change", onCapabilitiesChanged);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("keydown", onKeyboardInput, true);
    window.removeEventListener("wheel", onWheel, true);
  };
}

function subscribeInputInterfaceMode(onStoreChange: () => void): () => void {
  subscribers.add(onStoreChange);
  if (subscribers.size === 1) {
    publishedMode = currentInputInterfaceMode();
    cleanupBrowserListeners = installBrowserListeners();
  }
  return () => {
    subscribers.delete(onStoreChange);
    if (subscribers.size !== 0) return;
    cleanupBrowserListeners?.();
    cleanupBrowserListeners = null;
    observedMode = null;
    lastTouchPointerAt = Number.NEGATIVE_INFINITY;
    publishedMode = defaultInputInterfaceMode();
  };
}

function subscribeDefaultInputInterfaceMode(onStoreChange: () => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
  const media = Object.values(INPUT_INTERFACE_QUERIES).map((query) => window.matchMedia(query));
  for (const query of media) query.addEventListener?.("change", onStoreChange);
  return () => {
    for (const query of media) query.removeEventListener?.("change", onStoreChange);
  };
}

/** React bridge shared by every visible hint and the root CSS mode attribute. */
export function useInputInterfaceMode(): InputInterfaceMode {
  return useSyncExternalStore(subscribeInputInterfaceMode, currentInputInterfaceMode, () => "desktop");
}

/** Capability-only device default, for features that must never target a hybrid PC. */
export function useDefaultInputInterfaceMode(): InputInterfaceMode {
  return useSyncExternalStore(subscribeDefaultInputInterfaceMode, defaultInputInterfaceMode, () => "desktop");
}
