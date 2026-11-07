// 中文：全局指针守卫：抑制视图上的原生右键菜单/文本选择，并清除按钮焦点。
/**
 * What pointer presses are allowed to do to the page itself.
 *
 * The viewer is driven with the mouse: a right drag turns the camera, a left
 * drag on a panel edge resizes it, a left click in the viewport picks an actor.
 * Every one of those gestures has a browser default sitting on top of it -- the
 * context menu, a text selection smeared across whatever the drag crossed --
 * and the default is never what was meant. They are taken away here, once, for
 * the whole page rather than per component, because a captured drag ends
 * wherever the pointer has got to, which is usually somebody else's element.
 *
 * Two cases are deliberately left to the browser: a text field, whose own menu
 * is the only way to reach paste, and a live selection, which is the only way
 * to reach copy. `app.css` decides what can be selected at all, so the two
 * rules together put the menu exactly where it has something to offer.
 *
 * A pointer-activated button gives its focus back after the click as well. The
 * app flies and edits with bare keys, so leaving a toolbar button focused turns
 * a later Space into a second, accidental click. Keyboard activation carries a
 * click detail of zero and deliberately keeps focus, preserving the Tab route
 * and its visible focus ring.
 */

/** `input` types holding text worth copying out of, or pasting into. */
const TEXT_ENTRY_TYPES = new Set(["email", "number", "password", "search", "tel", "text", "url"]);

function isTextEntry(element: Element): boolean {
  if (element instanceof HTMLTextAreaElement) return true;
  if (element instanceof HTMLInputElement) return TEXT_ENTRY_TYPES.has(element.type);
  // True for anything inside an editing host, not just the host itself.
  return element instanceof HTMLElement && element.isContentEditable;
}

/**
 * Whether a live selection covers `node`.
 *
 * A right click that lands outside the selection collapses it before the menu
 * event is raised, which is what makes the ordinary stray click fall through to
 * `false`; only a right click on the highlight itself survives to here.
 */
function selectionCovers(node: Node): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  return selection.getRangeAt(0).intersectsNode(node);
}

/** Whether the browser's own menu is the right answer over this target. */
export function allowsNativeMenu(target: EventTarget | null): boolean {
  // Not an `Element` covers the document and the window: a right click that
  // hits neither an input nor text has nothing to offer.
  if (!(target instanceof Element)) return false;
  return isTextEntry(target) || selectionCovers(target);
}

/**
 * Whether a press is the plain left click a dismissal or a drag asks for.
 *
 * The other buttons are either spoken for -- the right one turns the camera --
 * or land wherever the pointer happened to be resting, so treating them as a
 * click is how a stray press closes a dialog or drags a panel edge.
 */
export function isPrimaryButton(event: { button: number }): boolean {
  return event.button === 0;
}

/**
 * Subscribe the page to the rules above. Returns the unsubscribe.
 *
 * The listener captures: the menu has to be off the table whatever a handler
 * further in does with the event, and the element the menu would open over is
 * not necessarily the one that owns the gesture.
 */
export function installPointerGuards(): () => void {
  const onPointerDown = (event: PointerEvent) => {
    // Middle-button region creation prevents the browser's default pointer
    // action, so it does not naturally blur the property field or toolbar
    // control that was used immediately beforehand. Leaving that control
    // focused makes `viewportKeyboardBlocked` correctly reserve every movement
    // shortcut for the stale control, and the live region/face/move preview
    // never sees the key. A press on the scene canvas explicitly hands the
    // keyboard route back to the viewport before any gesture claims the event.
    // 中文：按下场景画布时主动 blur 残留控件，把键盘焦点交还给视口。
    // A touch on a virtual stick or button drives the viewport the same way,
    // and it suppresses its own default action so it cannot take focus itself:
    // a text field left focused beside it would otherwise keep the camera
    // and every command frozen behind the keyboard guard.
    // 中文：按下虚拟按键同样把焦点交还给视口。
    const virtualControl = event.target instanceof Element && event.target.closest("[data-virtual-control]") !== null;
    if (!virtualControl
      && (!(event.target instanceof HTMLCanvasElement) || !event.target.classList.contains("scene-canvas"))) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) active.blur();
  };
  const onContextMenu = (event: MouseEvent) => {
    if (!allowsNativeMenu(event.target)) event.preventDefault();
  };
  const onClick = (event: MouseEvent) => {
    if (event.detail <= 0 || !(event.target instanceof Element)) return;
    // 中文：鼠标点击后释放按钮焦点，避免后续空格键重复触发点击。
    const button = event.target.closest("button");
    if (button instanceof HTMLButtonElement) button.blur();
  };
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("contextmenu", onContextMenu, true);
  window.addEventListener("click", onClick, true);
  return () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("contextmenu", onContextMenu, true);
    window.removeEventListener("click", onClick, true);
  };
}
