// 中文：全局键盘守卫：拦截浏览器默认命令并阻止视口在弹窗/输入框下误响应。
/**
 * What the keyboard is allowed to do to the browser.
 *
 * The viewer is flown with the keyboard and edited with it: W and Space move the
 * camera, 1 to 4 pick a tool, Ctrl+S writes the map back. Sitting underneath
 * nearly every one of those is a browser command that fires at the same moment
 * -- Ctrl+S is "save this page", Ctrl+D is "bookmark it", Ctrl+F opens a find
 * bar over the viewport, F5 throws an unsaved session away, and on Windows a
 * stray Alt drops focus into the menu bar, after which the camera stops
 * answering at all. None of them is ever what was meant here.
 *
 * The app's own handlers already cancel the few they claim, but only where they
 * claim them: `App.tsx` returns early on Ctrl+D unless something is selected and
 * on Ctrl+S unless edit mode is on, so exactly the presses that do nothing in
 * the app are the ones that reach the browser. Suppressing per-shortcut cannot
 * fix that; it has to be the page's answer to the whole keyboard.
 *
 * Both this and every app handler sit on `window`, so the order matters. This
 * one captures, which puts it first, and it only ever calls `preventDefault`.
 * That cancels the browser's command and nothing else: the event still travels,
 * so the listeners in `App.tsx`, `SceneController` and `FreeCameraController`
 * all run exactly as before, and none of them reads `defaultPrevented`. Calling
 * `stopPropagation` here instead would silently delete every shortcut the app
 * has -- which is why the rules below never do.
 *
 * Three things are deliberately left to the browser:
 *
 *  - Tab, the only way around the app without a mouse. Every control here draws
 *    a `:focus-visible` ring precisely because that route is supported.
 *  - F11, the only way into fullscreen -- and fullscreen is the condition the
 *    browser puts on `installKeyboardLock` before it will hand over Ctrl+W.
 *  - A field's own editing keys. Inside a text box only the chrome commands go;
 *    never a bare key, and never anything with Alt held, because AltGr arrives
 *    as Ctrl+Alt and swallowing it stops a German or Polish layout typing `@`.
 *
 * What no page can take, whatever this does: Ctrl+W, Ctrl+T, Ctrl+N, Ctrl+Tab,
 * Ctrl+L and F12 belong to the browser and are never delivered to the document.
 * `installKeyboardLock` is the only answer to those, and only while fullscreen.
 */

/** `input` types a caret sits in, where the browser's editing keys still apply. */
const TEXT_ENTRY_TYPES = new Set(["email", "number", "password", "search", "tel", "text", "url"]);

/** Controls that answer a bare Space, Enter or arrow key on their own. */
const KEYED_CONTROLS = "a[href], button, details, input, select, summary, textarea, [contenteditable], [tabindex]";
// 中文：控件自身处理按键时，视口的相机/编辑快捷键应让位。

/**
 * Touch-only on-screen controls (the virtual stick, look pad and command
 * buttons). They drive the viewport rather than take keys of their own, and a
 * thumb resting on one keeps it focused: counting them as keyed controls would
 * freeze the camera for exactly as long as the stick is held.
 */
const VIRTUAL_CONTROLS = "[data-virtual-control]";

/** Whether a control, rather than the map viewport, owns this keyboard target. */
export function isKeyboardControl(target: EventTarget | null): boolean {
  return target instanceof Element
    && target.closest(KEYED_CONTROLS) !== null
    && target.closest(VIRTUAL_CONTROLS) === null;
}

/**
 * Whether global viewport commands must stand down.
 *
 * A window-level event can have a synthetic target even while a real control
 * has focus, so both are checked. Dialog listeners still receive the event;
 * this only tells the camera and editor not to act on the map behind them.
 */
/** Whether a modal dialog owns the page, and with it the keyboard and every viewport command. */
export function modalOpen(): boolean {
  return document.querySelector('[aria-modal="true"]') !== null;
}

/**
 * The keys a focused button activates itself with.
 *
 * `isKeyboardControl` lets the viewport keep its keys while a virtual control
 * has focus (a resting thumb must not freeze the camera), so a focused virtual
 * button keeps back exactly these two itself: otherwise Enter would also reach
 * 应用 (region-apply) and Space would also fly the camera up, on top of the
 * button's own click.
 */
// 中文：按钮自身的激活键；获得焦点的虚拟按键独占 Enter/空格。
export function isActivationKey(key: string): boolean {
  return key === "Enter" || key === " ";
}

/** A focused virtual `<button>` receiving one of its own activation keys. */
function virtualButtonActivation(event: GuardedKeystroke): boolean {
  return isActivationKey(event.key)
    && event.target instanceof HTMLButtonElement
    && event.target.closest(VIRTUAL_CONTROLS) !== null;
}

export function viewportKeyboardBlocked(target: EventTarget | null): boolean {
  return modalOpen()
    || isKeyboardControl(target)
    || isKeyboardControl(document.activeElement);
}

/**
 * Browser commands worth taking even from a field.
 *
 * None of these means anything to a caret -- there is no sense in which Ctrl+P
 * belongs to a text box -- so they are the one group suppressed whether or not
 * one has focus. Everything else a field might want is left alone, which is
 * what keeps Ctrl+A, Ctrl+C and Ctrl+V working where they are needed.
 */
const CHROME_CODES = new Set([
  "KeyB", "KeyD", "KeyF", "KeyG", "KeyH", "KeyJ", "KeyK", "KeyO", "KeyP", "KeyR", "KeyS", "KeyU",
]);

/** Page zoom, which rescales the canvas and the panel layout along with it. */
const ZOOM_CODES = new Set(["Digit0", "Equal", "Minus", "Numpad0", "NumpadAdd", "NumpadSubtract"]);

/** Keys whose default is to scroll something, or to leave the page outright. */
const NAVIGATION_CODES = new Set([
  "ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp",
  "Backspace", "End", "Home", "PageDown", "PageUp", "Space",
]);

/** F1 to F10 and F12. F11 is left alone -- see the note above. */
const FUNCTION_KEY = /^F(?:[1-9]|10|12)$/;

/** The parts of a `KeyboardEvent` the rules actually read. */
export interface GuardedKeystroke {
  code: string;
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  target: EventTarget | null;
}

/** Whether a caret is showing in `target`, so printable keys are its own. */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) return TEXT_ENTRY_TYPES.has(target.type);
  // Match descendants as well as the editing host itself.
  return target instanceof Element
    && target.closest('[contenteditable]:not([contenteditable="false"])') !== null;
}

/**
 * Whether `target` does something with a bare navigation key itself.
 *
 * Space presses a focused button, the arrows walk a `select` and drag a slider,
 * and Enter submits. Those are the browser defaults that carry the app's own
 * keyboard route, so the scroll keys are only taken away out in the chrome and
 * the viewport, where the sole default left is to scroll something.
 */
function answersKeysItself(target: EventTarget | null): boolean {
  return isKeyboardControl(target);
}

/**
 * Whether anything is highlighted anywhere on the page.
 *
 * `app.css` makes the readouts and the fields the only selectable things, so a
 * live selection means a builder is part-way through copying a coordinate out.
 * Ctrl+C is left alone for exactly as long as that is true -- the same bargain
 * `pointerGuards` strikes to keep the native menu over a highlight.
 */
function hasLiveSelection(): boolean {
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed && selection.rangeCount > 0;
}

/** Whether the browser's command for this keystroke should be cancelled. */
export function suppressesBrowserDefault(event: GuardedKeystroke): boolean {
  if (event.key === "Tab" || event.key === "F11") return false;
  const control = event.ctrlKey || event.metaKey;
  if (isTextEntryTarget(event.target)) {
    // Alt is never touched over a field: AltGr reports as Ctrl+Alt, and it is
    // how a good part of Europe types the characters above the number row.
    // 中文：输入框内不拦截 Alt，因为 AltGr 会以 Ctrl+Alt 形式上报。
    if (event.altKey) return false;
    return FUNCTION_KEY.test(event.key) || (control && (CHROME_CODES.has(event.code) || ZOOM_CODES.has(event.code)));
  }
  if (control && event.code === "KeyC" && hasLiveSelection()) return false;
  if (control || event.altKey || FUNCTION_KEY.test(event.key)) return true;
  // Space presses a focused virtual button just as it presses any other; the
  // button stops the key reaching the viewport (see `usePress`), so leaving
  // its default alone here cannot also fly the camera.
  return NAVIGATION_CODES.has(event.code) && !answersKeysItself(event.target) && !virtualButtonActivation(event);
}

/**
 * Subscribe the page to the rules above. Returns the unsubscribe.
 *
 * Capture, so that this runs before the app's own `window` listeners rather
 * than after whichever of them handled the key first.
 */
export function installKeyboardGuards(): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (suppressesBrowserDefault(event)) event.preventDefault();
  };
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}

/** The slice of the Keyboard Lock API this uses; it is not in lib.dom yet. */
interface KeyboardLockApi {
  lock(codes?: string[]): Promise<void>;
  unlock(): void;
}

function keyboardApi(): KeyboardLockApi | null {
  const api = (navigator as Navigator & { keyboard?: KeyboardLockApi }).keyboard;
  return api && typeof api.lock === "function" ? api : null;
}

/** Whether this browser offers the lock at all -- Chromium does, others do not. */
export function keyboardLockSupported(): boolean {
  return keyboardApi() !== null;
}

/**
 * Hold the keys no page is normally given, for as long as the viewer is fullscreen.
 *
 * `preventDefault` cannot reach Ctrl+W or Ctrl+T: the browser acts on them
 * before the document is told, which is the whole point of reserving them. The
 * Keyboard Lock API is the documented exception, and it charges fullscreen for
 * it -- outside fullscreen the call is accepted and simply does nothing, so
 * there is no state to keep beyond what `document.fullscreenElement` says.
 *
 * Shaped as an effect: pass the setting, get the teardown, and let a change of
 * the setting re-run it. The lock is released on the way out even if the page
 * is still fullscreen, since leaving it held would outlive the preference.
 */
export function installKeyboardLock(enabled: boolean): () => void {
  const api = keyboardApi();
  if (!api) return () => {};
  let held = false;
  const sync = (): void => {
    const wanted = enabled && document.fullscreenElement !== null;
    if (wanted === held) return;
    held = wanted;
    // A rejected lock leaves nothing held, so the flag has to come back down or
    // the next sync would skip the retry.
    if (wanted) void api.lock().catch(() => { held = false; });
    else api.unlock();
  };
  sync();
  document.addEventListener("fullscreenchange", sync);
  return () => {
    document.removeEventListener("fullscreenchange", sync);
    if (held) api.unlock();
    held = false;
  };
}
