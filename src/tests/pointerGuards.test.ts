import { afterEach, describe, expect, it } from "vitest";
import { allowsNativeMenu, installPointerGuards, isPrimaryButton } from "../ui/pointerGuards";
import { viewportKeyboardBlocked } from "../ui/keyboardGuards";

const uninstalls: (() => void)[] = [];

function install(): void {
  uninstalls.push(installPointerGuards());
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

function rightClick(target: Element): MouseEvent {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 });
  target.dispatchEvent(event);
  return event;
}

function click(target: Element, detail = 1): MouseEvent {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail });
  target.dispatchEvent(event);
  return event;
}

function pointerDown(target: Element, button: number): MouseEvent {
  const event = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button });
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

describe("pointer guards", () => {
  it("takes the menu away from the chrome and the viewport", () => {
    install();
    const button = mount(document.createElement("button"));
    const canvas = mount(document.createElement("canvas"));
    expect(rightClick(button).defaultPrevented).toBe(true);
    expect(rightClick(canvas).defaultPrevented).toBe(true);
  });

  it("leaves the menu to the fields that need paste", () => {
    install();
    expect(rightClick(input("text")).defaultPrevented).toBe(false);
    expect(rightClick(input("number")).defaultPrevented).toBe(false);
    expect(rightClick(mount(document.createElement("textarea"))).defaultPrevented).toBe(false);
  });

  it("counts a control as chrome, not as a field", () => {
    // Nothing to copy out of a checkbox or a slider, so the fact that they are
    // `input` elements does not buy them a menu.
    expect(allowsNativeMenu(input("checkbox"))).toBe(false);
    expect(allowsNativeMenu(input("range"))).toBe(false);
    expect(allowsNativeMenu(input("color"))).toBe(false);
    expect(allowsNativeMenu(null)).toBe(false);
  });

  it("keeps the menu over a live selection and nowhere else", () => {
    install();
    const readout = mount(document.createElement("span"));
    readout.textContent = "122.0, 98.0, 122.0";
    const elsewhere = mount(document.createElement("button"));
    select(readout);
    expect(rightClick(readout).defaultPrevented).toBe(false);
    expect(rightClick(elsewhere).defaultPrevented).toBe(true);
  });

  it("hands the page back when uninstalled", () => {
    const uninstall = installPointerGuards();
    const button = mount(document.createElement("button"));
    expect(rightClick(button).defaultPrevented).toBe(true);
    uninstall();
    expect(rightClick(button).defaultPrevented).toBe(false);
  });

  it("admits only the left button as a click", () => {
    expect(isPrimaryButton({ button: 0 })).toBe(true);
    expect(isPrimaryButton({ button: 1 })).toBe(false);
    expect(isPrimaryButton({ button: 2 })).toBe(false);
  });

  it("releases a button after a pointer click, including through its icon", () => {
    install();
    const button = mount(document.createElement("button"));
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    button.append(icon);
    button.focus();
    expect(document.activeElement).toBe(button);
    click(icon);
    expect(document.activeElement).not.toBe(button);
  });

  it("hands focused controls back to scene gestures before middle-button shortcuts", () => {
    install();
    const field = input("number");
    const scene = mount(document.createElement("canvas"));
    scene.className = "scene-canvas";
    field.focus();
    expect(viewportKeyboardBlocked(null)).toBe(true);

    const press = pointerDown(scene, 1);

    expect(press.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(field);
    expect(viewportKeyboardBlocked(null)).toBe(false);
  });

  it("does not blur controls for non-scene canvases", () => {
    install();
    const field = input("number");
    const preview = mount(document.createElement("canvas"));
    field.focus();

    pointerDown(preview, 1);

    expect(document.activeElement).toBe(field);
    expect(viewportKeyboardBlocked(null)).toBe(true);
  });

  it("keeps focus for keyboard activation and non-button controls", () => {
    install();
    const button = mount(document.createElement("button"));
    button.focus();
    click(button, 0);
    expect(document.activeElement).toBe(button);

    const field = input("text");
    field.focus();
    click(field);
    expect(document.activeElement).toBe(field);
  });

  it("stops releasing button focus once uninstalled", () => {
    const uninstall = installPointerGuards();
    const button = mount(document.createElement("button"));
    uninstall();
    button.focus();
    click(button);
    expect(document.activeElement).toBe(button);
  });
});
