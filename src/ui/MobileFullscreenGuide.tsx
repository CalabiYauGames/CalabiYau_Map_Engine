import { useEffect, useState, useSyncExternalStore } from "react";
import { Maximize, RotateCw, Smartphone } from "lucide-react";
import { useDefaultInputInterfaceMode, type InputInterfaceMode } from "./inputInterface";

const ORIENTATION_PORTRAIT_QUERY = "(orientation: portrait)";
const DISPLAY_FULLSCREEN_QUERY = "(display-mode: fullscreen)";
const DISPLAY_STANDALONE_QUERY = "(display-mode: standalone)";

export type MobileFullscreenGuideState =
  | "hidden"
  | "rotate-and-fullscreen"
  | "enter-fullscreen"
  | "rotate-only";

export interface MobilePresentationState {
  inputMode: InputInterfaceMode;
  fullscreen: boolean;
  portrait: boolean;
}

/** The four product states, kept pure so every orientation/fullscreen edge is testable. */
export function resolveMobileFullscreenGuideState(
  state: MobilePresentationState,
): MobileFullscreenGuideState {
  if (state.inputMode !== "touch") return "hidden";
  if (state.fullscreen) return state.portrait ? "rotate-only" : "hidden";
  return state.portrait ? "rotate-and-fullscreen" : "enter-fullscreen";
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
  // Capability-only mode keeps a touch-screen desktop from receiving a phone
  // fullscreen prompt even after the user happens to tap its screen once.
  const inputMode = useDefaultInputInterfaceMode();
  const presentation = usePresentationSnapshot();
  const fullscreen = presentation.startsWith("fullscreen");
  const portrait = presentation.endsWith("portrait");
  const state = resolveMobileFullscreenGuideState({ inputMode, fullscreen, portrait });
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
