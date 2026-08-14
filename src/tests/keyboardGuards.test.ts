import { afterEach, describe, expect, it } from "vitest";
import { installKeyboardGuards, suppressesBrowserDefault, viewportKeyboardBlocked } from "../ui/keyboardGuards";

const uninstalls: (() => void)[] = [];

function install(): void {
  uninstalls.push(installKeyboardGuards());
}

function mount<T extends HTMLElement>(element: T): T {
  document.body.append(element);
  return element;
}

function input(type: string): HTMLInputElement {
  const element = document.createElement("input");
  element.type = type;
  return mount(element);
}

interface Chord {
  code?: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
}

/**
 * Press `key` on `target`, and hand the event back so the caller can read
 * `defaultPrevented`. `cancelable` is what lets that flag move at all, and
 * `bubbles` is what carries the event past the capturing guard on `window`.
 */
function press(target: EventTarget, key: string, chord: Chord = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, code: chord.code ?? key, ...chord });
  target.dispatchEvent(event);
  return event;
}

/** Highlight the text of `element`, the way a drag or a double click would. */
function select(element: Element): void {
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

afterEach(() => {
  while (uninstalls.length) uninstalls.pop()?.();
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

describe("keyboard guards", () => {
  it("blocks global viewport commands for controls, editing hosts and modal dialogs", () => {
    const canvas = mount(document.createElement("canvas"));
    const field = input("text");
    expect(viewportKeyboardBlocked(field)).toBe(true);
    field.focus();
    expect(viewportKeyboardBlocked(canvas)).toBe(true);
    field.blur();
    expect(viewportKeyboardBlocked(canvas)).toBe(false);

    const editable = mount(document.createElement("div"));
    editable.setAttribute("contenteditable", "true");
    expect(viewportKeyboardBlocked(editable.appendChild(document.createElement("span")))).toBe(true);

    const modal = mount(document.createElement("section"));
    modal.setAttribute("aria-modal", "true");
    expect(viewportKeyboardBlocked(canvas)).toBe(true);
  });

  it("takes the browser's commands away from the viewport", () => {
    install();
    const canvas = mount(document.createElement("canvas"));
    expect(press(canvas, "s", { ctrlKey: true, code: "KeyS" }).defaultPrevented).toBe(true);
    expect(press(canvas, "d", { ctrlKey: true, code: "KeyD" }).defaultPrevented).toBe(true);
    expect(press(canvas, "f", { ctrlKey: true, code: "KeyF" }).defaultPrevented).toBe(true);
    expect(press(canvas, "p", { ctrlKey: true, code: "KeyP" }).defaultPrevented).toBe(true);
    expect(press(canvas, "F5").defaultPrevented).toBe(true);
    expect(press(canvas, "ArrowLeft", { altKey: true }).defaultPrevented).toBe(true);
    expect(press(canvas, "Backspace").defaultPrevented).toBe(true);
  });

  // The reason the guard exists rather than a preventDefault per shortcut: the
  // app claims these two, but only inside edit mode with a selection, so the
  // presses that do nothing here are exactly the ones that reached the browser.
  it("cancels the shortcuts the app only sometimes claims", () => {
    install();
    const canvas = mount(document.createElement("canvas"));
    expect(press(canvas, "s", { ctrlKey: true, code: "KeyS" }).defaultPrevented).toBe(true);
    expect(press(canvas, "d", { ctrlKey: true, code: "KeyD" }).defaultPrevented).toBe(true);
  });

  // Nothing in the app is reachable without Tab, and fullscreen is the price
  // the Keyboard Lock API charges, so F11 has to stay the way in.
  it("leaves Tab and F11 to the browser", () => {
    install();
    const canvas = mount(document.createElement("canvas"));
    expect(press(canvas, "Tab").defaultPrevented).toBe(false);
    expect(press(canvas, "F11").defaultPrevented).toBe(false);
  });

  it("never touches ordinary letter keys used by the camera and tools", () => {
    install();
    const canvas = mount(document.createElement("canvas"));
    for (const [key, code] of [["w", "KeyW"], ["e", "KeyE"], ["q", "KeyQ"], ["1", "Digit1"], ["b", "KeyB"], ["r", "KeyR"]]) {
      expect(press(canvas, key, { code }).defaultPrevented).toBe(false);
    }
    // Space belongs to the camera over the viewport, so the browser's scroll is
    // cancelled even though the event continues to the camera listener.
    expect(press(canvas, " ", { code: "Space" }).defaultPrevented).toBe(true);
  });

  it("keeps a field's own editing keys and takes only the chrome commands", () => {
    install();
    const field = input("text");
    for (const [key, code] of [["a", "KeyA"], ["c", "KeyC"], ["v", "KeyV"], ["x", "KeyX"], ["z", "KeyZ"]]) {
      expect(press(field, key, { ctrlKey: true, code }).defaultPrevented).toBe(false);
    }
    expect(press(field, "ArrowLeft").defaultPrevented).toBe(false);
    expect(press(field, "Home").defaultPrevented).toBe(false);
    expect(press(field, "Backspace").defaultPrevented).toBe(false);
    expect(press(field, "a", { code: "KeyA" }).defaultPrevented).toBe(false);
    // No sense in which these belong to a caret, so they go even here.
    expect(press(field, "s", { ctrlKey: true, code: "KeyS" }).defaultPrevented).toBe(true);
    expect(press(field, "p", { ctrlKey: true, code: "KeyP" }).defaultPrevented).toBe(true);
    expect(press(field, "F5").defaultPrevented).toBe(true);
  });

  // AltGr arrives as Ctrl+Alt, and it is how a German or Polish layout reaches
  // the characters above the number row. Swallowing it stops them typing.
  it("lets AltGr through to a field", () => {
    install();
    const field = input("text");
    expect(press(field, "@", { altKey: true, ctrlKey: true, code: "KeyQ" }).defaultPrevented).toBe(false);
    expect(press(mount(document.createElement("textarea")), "€", { altKey: true, ctrlKey: true, code: "KeyE" }).defaultPrevented).toBe(false);
  });

  it("counts a control as chrome, not as a field", () => {
    // A slider holds no caret, so Ctrl+F over one is still the browser's find
    // bar rather than anything the control wanted.
    expect(suppressesBrowserDefault({ code: "KeyF", key: "f", altKey: false, ctrlKey: true, metaKey: false, target: input("range") })).toBe(true);
    expect(suppressesBrowserDefault({ code: "KeyF", key: "f", altKey: false, ctrlKey: true, metaKey: false, target: input("checkbox") })).toBe(true);
  });

  // Space presses a focused button and the arrows walk a select: those defaults
  // are the app's keyboard route, not the browser's, so they survive.
  it("leaves the scroll keys to whatever answers them itself", () => {
    install();
    expect(press(mount(document.createElement("button")), " ", { code: "Space" }).defaultPrevented).toBe(false);
    expect(press(mount(document.createElement("select")), "ArrowDown").defaultPrevented).toBe(false);
    expect(press(input("range"), "ArrowRight").defaultPrevented).toBe(false);
    expect(press(mount(document.createElement("canvas")), " ", { code: "Space" }).defaultPrevented).toBe(true);
  });

  it("keeps copy working over a live selection and nowhere else", () => {
    install();
    const readout = mount(document.createElement("span"));
    readout.textContent = "122.0, 98.0, 122.0";
    const elsewhere = mount(document.createElement("canvas"));
    expect(press(elsewhere, "c", { ctrlKey: true, code: "KeyC" }).defaultPrevented).toBe(true);
    select(readout);
    expect(press(readout, "c", { ctrlKey: true, code: "KeyC" }).defaultPrevented).toBe(false);
  });

  it("treats Command as Control, for the same shortcuts", () => {
    install();
    const canvas = mount(document.createElement("canvas"));
    expect(press(canvas, "s", { metaKey: true, code: "KeyS" }).defaultPrevented).toBe(true);
    expect(press(canvas, "0", { metaKey: true, code: "Digit0" }).defaultPrevented).toBe(true);
  });

  it("hands the page back when uninstalled", () => {
    const uninstall = installKeyboardGuards();
    const canvas = mount(document.createElement("canvas"));
    expect(press(canvas, "s", { ctrlKey: true, code: "KeyS" }).defaultPrevented).toBe(true);
    uninstall();
    expect(press(canvas, "s", { ctrlKey: true, code: "KeyS" }).defaultPrevented).toBe(false);
  });
});
