// 中文：移动端全屏/横屏引导：根据设备类型、方向与全屏状态给出提示。
import { useEffect, useState, useSyncExternalStore } from "react";
import { Maximize, RotateCw, Smartphone } from "lucide-react";

const ORIENTATION_PORTRAIT_QUERY = "(orientation: portrait)";
const DISPLAY_FULLSCREEN_QUERY = "(display-mode: fullscreen)";
const DISPLAY_STANDALONE_QUERY = "(display-mode: standalone)";

export type MobileFullscreenGuideState =
  | "hidden"
  | "rotate-and-fullscreen"
  | "enter-fullscreen"
  | "rotate-only";

export interface MobilePresentationState {
  mobile: boolean;
  fullscreen: boolean;
  portrait: boolean;
}

/** The four product states, kept pure so every orientation/fullscreen edge is testable. */
export function resolveMobileFullscreenGuideState(
  state: MobilePresentationState,
): MobileFullscreenGuideState {
  if (!state.mobile) return "hidden";
  if (state.fullscreen) return state.portrait ? "rotate-only" : "hidden";
  return state.portrait ? "rotate-and-fullscreen" : "enter-fullscreen";
}

export interface MobileDeviceSignals {
  /** Low-entropy User-Agent Client Hint exposed by Chromium. */
  userAgentDataMobile?: boolean;
  /** Legacy UA remains available on iOS and non-Chromium mobile browsers. */
  userAgent: string;
  /** iPadOS can deliberately advertise a desktop Macintosh UA. */
  platform: string;
  maxTouchPoints: number;
  /** Conservative fallback for a phone using the browser's desktop-site mode. */
  coarsePointer?: boolean;
  noHover?: boolean;
  screenWidth?: number;
  screenHeight?: number;
}

const MOBILE_USER_AGENT = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i;
const DESKTOP_USER_AGENT = /Windows NT|CrOS/i;
const DESKTOP_PLATFORM = /^(?:Win|Linux (?:x86_64|i686))/i;
const PHONE_SCREEN_MAX_CSS_PX = 600;

/**
 * Recognise the physical browser class independently from its attached input.
 * A phone may expose a fine pointer or hover through a stylus, mouse, vendor
 * quirk, or remote-control layer; that must not silently turn it into a PC.
 */
export function resolveMobileDevice(signals: MobileDeviceSignals): boolean {
  if (signals.userAgentDataMobile === true) return true;
  // 中文：触控笔或外接鼠标不会把手机误判为桌面浏览器。
  if (MOBILE_USER_AGENT.test(signals.userAgent)) return true;
  if (signals.platform === "MacIntel" && signals.maxTouchPoints > 1) return true;

  // A small or heavily scaled touch PC can have the same pointer signals as a
  // phone. Desktop-site mode on Android still reports an ARM Linux platform,
  // so explicit desktop OS markers can be rejected without losing that case.
  if (DESKTOP_USER_AGENT.test(signals.userAgent) || DESKTOP_PLATFORM.test(signals.platform)) return false;

  // "Request desktop site" can remove both the mobile UA token and the
  // positive UA-CH bit. Keep this fallback deliberately phone-sized so an
  // unknown touch-only desktop platform does not receive mobile guidance.
  const shortEdge = Math.min(
    signals.screenWidth ?? Number.POSITIVE_INFINITY,
    signals.screenHeight ?? Number.POSITIVE_INFINITY,
  );
  return signals.coarsePointer === true
    && signals.noHover === true
    && signals.maxTouchPoints > 0
    && shortEdge > 0
    && shortEdge <= PHONE_SCREEN_MAX_CSS_PX;
}

type NavigatorWithUAData = Navigator & {
  userAgentData?: { mobile?: boolean };
};

export function isMobileDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const current = navigator as NavigatorWithUAData;
  return resolveMobileDevice({
    userAgentDataMobile: typeof current.userAgentData?.mobile === "boolean"
      ? current.userAgentData.mobile
      : undefined,
    userAgent: current.userAgent ?? "",
    platform: current.platform ?? "",
    maxTouchPoints: current.maxTouchPoints ?? 0,
    coarsePointer: matches("(pointer: coarse)"),
    noHover: matches("(hover: none)"),
    screenWidth: typeof screen === "undefined" ? undefined : screen.width,
    screenHeight: typeof screen === "undefined" ? undefined : screen.height,
  });
}

function matches(query: string): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia(query).matches;
}

type LegacyDocument = Document & { webkitFullscreenElement?: Element | null };
type StandaloneNavigator = Navigator & { standalone?: boolean };

/** Fullscreen includes installed/standalone display modes, not only the DOM API. */
export function isAppFullscreen(): boolean {
  return Boolean(
    document.fullscreenElement
    || (document as LegacyDocument).webkitFullscreenElement
    || matches(DISPLAY_FULLSCREEN_QUERY)
    || matches(DISPLAY_STANDALONE_QUERY)
    || (navigator as StandaloneNavigator).standalone === true,
  );
}

function isPortraitViewport(): boolean {
  if (typeof window.matchMedia === "function") return window.matchMedia(ORIENTATION_PORTRAIT_QUERY).matches;
  const viewport = window.visualViewport;
  const width = viewport?.width ?? window.innerWidth;
  const height = viewport?.height ?? window.innerHeight;
  return height >= width;
}

type PresentationSnapshot = "windowed-portrait" | "windowed-landscape" | "fullscreen-portrait" | "fullscreen-landscape";

function currentPresentationSnapshot(): PresentationSnapshot {
  return `${isAppFullscreen() ? "fullscreen" : "windowed"}-${isPortraitViewport() ? "portrait" : "landscape"}`;
}

function subscribePresentation(onStoreChange: () => void): () => void {
  const media = typeof window.matchMedia === "function"
    ? [
      window.matchMedia(ORIENTATION_PORTRAIT_QUERY),
      window.matchMedia(DISPLAY_FULLSCREEN_QUERY),
      window.matchMedia(DISPLAY_STANDALONE_QUERY),
    ]
    : [];
  for (const query of media) query.addEventListener?.("change", onStoreChange);
  document.addEventListener("fullscreenchange", onStoreChange);
  document.addEventListener("webkitfullscreenchange", onStoreChange);
  window.addEventListener("orientationchange", onStoreChange);
  window.addEventListener("resize", onStoreChange);
  window.visualViewport?.addEventListener("resize", onStoreChange);
  screen.orientation?.addEventListener?.("change", onStoreChange);
  return () => {
    for (const query of media) query.removeEventListener?.("change", onStoreChange);
    document.removeEventListener("fullscreenchange", onStoreChange);
    document.removeEventListener("webkitfullscreenchange", onStoreChange);
    window.removeEventListener("orientationchange", onStoreChange);
    window.removeEventListener("resize", onStoreChange);
    window.visualViewport?.removeEventListener("resize", onStoreChange);
    screen.orientation?.removeEventListener?.("change", onStoreChange);
  };
}

function usePresentationSnapshot(): PresentationSnapshot {
  return useSyncExternalStore(
    subscribePresentation,
    currentPresentationSnapshot,
    () => "windowed-landscape",
  );
}

type LegacyFullscreenElement = HTMLElement & {
  webkitRequestFullscreen?: () => Promise<void> | void;
};

export function canRequestAppFullscreen(element: HTMLElement = document.documentElement): boolean {
  return typeof element.requestFullscreen === "function"
    || typeof (element as LegacyFullscreenElement).webkitRequestFullscreen === "function";
}

/** Invoke synchronously from the button click so the browser keeps user activation. */
export function requestAppFullscreen(element: HTMLElement = document.documentElement): Promise<void> | null {
  const request = typeof element.requestFullscreen === "function"
    ? element.requestFullscreen
    : (element as LegacyFullscreenElement).webkitRequestFullscreen;
  if (!request) return null;
  try {
    return Promise.resolve(request.call(element));
  } catch (error) {
    return Promise.reject(error);
  }
}

type LockableOrientation = ScreenOrientation & {
  lock?: (orientation: "landscape") => Promise<void>;
};

function tryLockLandscape(): void {
  const orientation = screen.orientation as LockableOrientation | undefined;
  if (typeof orientation?.lock !== "function") return;
  try {
    // Lock failure is independent from fullscreen success. The guide remains in
    // rotate-only state and gives a truthful manual instruction in that case.
    void Promise.resolve(orientation.lock("landscape")).catch(() => undefined);
  } catch {
    // Some WebViews expose lock() but throw before returning a promise.
  }
}

function unavailableInstruction(portrait: boolean): string {
  return portrait
    ? "请先横置手机，再从浏览器的页面菜单选择“进入全屏”或“隐藏工具栏”；若没有这些选项，可继续以横屏使用。"
    : "请从浏览器的页面菜单选择“进入全屏”或“隐藏工具栏”；若没有这些选项，可继续使用当前横屏视图。";
}

/** Non-modal phone guidance that disappears as soon as the requested state is reached. */
export function MobileFullscreenGuide() {
  // Device identity is intentionally independent from input vocabulary. Some
  // phones report a fine/hover-capable auxiliary pointer and used to lose this
  // guide even though they are still physically phone-sized browsers.
  const mobile = isMobileDevice();
  const presentation = usePresentationSnapshot();
  const fullscreen = presentation.startsWith("fullscreen");
  const portrait = presentation.endsWith("portrait");
  const state = resolveMobileFullscreenGuideState({ mobile, fullscreen, portrait });
  const [requesting, setRequesting] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);

  useEffect(() => {
    setRequesting(false);
    setRequestFailed(false);
  }, [state]);

  if (state === "hidden") return null;
  const available = canRequestAppFullscreen();
  const rotateOnly = state === "rotate-only";
  const title = rotateOnly
    ? "请将手机旋转为横屏"
    : state === "rotate-and-fullscreen" ? "建议横屏并全屏使用" : "建议进入全屏";
  const detail = rotateOnly
    ? "当前已是全屏；横置手机后提示会自动消失。"
    : requestFailed
      ? "浏览器拒绝进入全屏。请横置手机，并从浏览器的页面菜单选择“进入全屏”或“隐藏工具栏”。"
      : available
        ? state === "rotate-and-fullscreen"
          ? "横屏可为地图和工具栏留出更多空间；如未自动旋转，请手动横置手机。"
          : "全屏可收起浏览器栏，为地图和工具栏留出更多空间。"
        : unavailableInstruction(portrait);

  const requestFullscreen = (): void => {
    // This call must stay directly inside the click stack for user activation.
    // 中文：必须在点击调用栈内同步请求全屏，以保留用户激活权限。
    const request = requestAppFullscreen();
    if (!request) return;
    setRequesting(true);
    void request.then(() => {
      setRequesting(false);
      tryLockLandscape();
    }).catch(() => {
      setRequesting(false);
      setRequestFailed(true);
    });
  };

  return <aside className="mobile-fullscreen-guide" role="status" aria-live="polite">
    <span className="mobile-fullscreen-guide-icon" aria-hidden="true">
      {rotateOnly ? <RotateCw size={20} /> : <Smartphone size={20} />}
    </span>
    <span className="mobile-fullscreen-guide-copy">
      <strong>{title}</strong>
      <span>{detail}</span>
    </span>
    {!rotateOnly && available ? <button
      type="button"
      className="primary-command"
      disabled={requesting}
      onClick={requestFullscreen}
    ><Maximize size={15} />{requesting
      ? "正在进入…"
      : state === "rotate-and-fullscreen" ? "横屏并进入全屏" : "进入全屏"}</button> : null}
  </aside>;
}
