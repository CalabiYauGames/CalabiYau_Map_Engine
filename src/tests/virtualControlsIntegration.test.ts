import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isActivationKey,
  isKeyboardControl,
  modalOpen,
  suppressesBrowserDefault,
  viewportKeyboardBlocked,
} from "../ui/keyboardGuards";
import { installPointerGuards } from "../ui/pointerGuards";
import { virtualCommandEvent } from "../ui/virtual/virtualCommandEvent";
import { useVirtualInputStore, virtualBoostActive, virtualModifierLatches } from "../state/virtualInputStore";

const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");

function sourceBetween(startText: string, endText: string): string {
  const start = APP_SOURCE.indexOf(startText);
  const end = APP_SOURCE.indexOf(endText, start);
  expect(start, startText).toBeGreaterThanOrEqual(0);
  expect(end, endText).toBeGreaterThan(start);
  return APP_SOURCE.slice(start, end);
}

afterEach(() => {
  document.body.replaceChildren();
  useVirtualInputStore.setState({
    boost: false, shift: false, ctrl: false, drill: false, regionMode: false, layoutEditing: false,
  });
});

describe("virtual controls and the keyboard focus guard", () => {
  it("does not let a focused virtual button freeze the viewport, while ordinary controls still do", () => {
    const layer = document.createElement("div");
    const virtualButton = document.createElement("button");
    virtualButton.dataset.virtualControl = "";
    layer.append(virtualButton);
    const ordinary = document.createElement("button");
    document.body.append(layer, ordinary);

    expect(isKeyboardControl(virtualButton)).toBe(false);
    virtualButton.focus();
    expect(document.activeElement).toBe(virtualButton);
    expect(viewportKeyboardBlocked(null)).toBe(false);

    expect(isKeyboardControl(ordinary)).toBe(true);
    ordinary.focus();
    expect(viewportKeyboardBlocked(null)).toBe(true);
  });

  it("treats a tabindex-bearing element inside the virtual layer as viewport-owned too", () => {
    const pad = document.createElement("div");
    pad.dataset.virtualControl = "";
    pad.tabIndex = -1;
    document.body.append(pad);
    expect(isKeyboardControl(pad)).toBe(false);
  });

  it("hands focus back to the viewport when a virtual control is pressed", () => {
    const uninstall = installPointerGuards();
    try {
      const field = document.createElement("input");
      const stick = document.createElement("div");
      stick.dataset.virtualControl = "";
      document.body.append(field, stick);
      field.focus();
      expect(document.activeElement).toBe(field);
      stick.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
      expect(document.activeElement).not.toBe(field);
    } finally {
      uninstall();
    }
  });
});

describe("virtual command events", () => {
  it("carries no key at all and takes its modifiers from the latches", () => {
    useVirtualInputStore.getState().setLatch("shift", true);
    const event = virtualCommandEvent(true, virtualModifierLatches());
    expect(event).toMatchObject({ code: "", key: "", repeat: true, shiftKey: true, ctrlKey: false, metaKey: false, altKey: false });
    expect(() => event.preventDefault()).not.toThrow();
  });

  it("defaults every latch off, so a desktop session reads no virtual modifier", () => {
    expect(virtualModifierLatches()).toEqual({ shift: false, ctrl: false });
    const state = useVirtualInputStore.getState();
    expect([state.boost, state.drill, state.regionMode, state.layoutEditing]).toEqual([false, false, false, false]);
  });
});

describe("App wiring of the touch overlay", () => {
  it("routes virtual commands through the same gated body as the editor keyboard", () => {
    const keyboard = sourceBetween("The editor's keyboard.", "const openEditMenu");
    expect(keyboard).toContain("const runCommand = (");
    expect(keyboard).toContain("if (viewportKeyboardBlocked(event.target)) return;");
    expect(keyboard).toContain("runCommand(event, (command) => shortcutMatches(event, command, bindings), bindings);");
    expect(keyboard).toContain("runCommand(event, (candidate) => candidate === command");
    expect(keyboard).toContain("virtualEditorCommandRef.current = runVirtualCommand;");
    // The body starts with the read-only gate, before any command can run.
    expect(keyboard.indexOf("projectSessionRef.current?.readOnlyReason"))
      .toBeLessThan(keyboard.indexOf("EDIT_GESTURE_BLOCKED_COMMANDS.some"));
  });

  it("dispatches a virtual press to the viewport first and the editor second, never as a KeyboardEvent", () => {
    const actions = sourceBetween("const virtualControlsActions = useMemo", "/** The editor latches belong");
    expect(actions.indexOf("controllerRef.current?.runViewportCommand(command);"))
      .toBeLessThan(actions.indexOf("virtualEditorCommandRef.current?.(virtualCommandEvent(repeat, virtualModifierLatches()), command);"));
    expect(actions).toContain("if (modalOpen()) return;");
    expect(actions).toContain("useVirtualInputStore.getState().layoutEditing");
    expect(APP_SOURCE).not.toContain("new KeyboardEvent(");
  });

  it("mounts the overlay only when shown, and stands the shortcut strip down beside it", () => {
    expect(APP_SOURCE).toContain("shouldShowVirtualControls(virtualControlsMode, virtualCapabilityMode, isMobileDevice())");
    expect(APP_SOURCE).toContain("const virtualCapabilityMode = useDefaultInputInterfaceMode();");
    expect(APP_SOURCE).toContain("{virtualControlsShown ? <VirtualControls");
    expect(APP_SOURCE).toContain("{virtualControlsShown ? null : <ContextShortcutHints items={shortcutHints} onOpen={openShortcutHelp} />}");
  });

  it("lets the drill latch stand in for the held drill key and drops editor latches with edit mode", () => {
    expect(APP_SOURCE).toContain("selectionDrillHeldCodeRef.current !== null || useVirtualInputStore.getState().drill");
    expect(APP_SOURCE).toContain("if (!editing) useVirtualInputStore.getState().resetEditLatches();");
  });
});

describe("review fixes kept in place", () => {
  const SCENE_SOURCE = readFileSync(resolve(process.cwd(), "src/scene/SceneController.ts"), "utf8");
  const SETTINGS_SOURCE = readFileSync(resolve(process.cwd(), "src/ui/SettingsDialog.tsx"), "utf8");

  it("lets go of the finger the 区域 latch owned when the latch is switched off", () => {
    const start = SCENE_SOURCE.indexOf("useVirtualInputStore.subscribe((state, previous) => {");
    const end = SCENE_SOURCE.indexOf("this.cancelPointRegion();", start);
    expect(start).toBeGreaterThanOrEqual(0);
    const body = SCENE_SOURCE.slice(start, end);
    expect(body).toContain("this.touchPrimary.cancel(owned.pointerId)");
    expect(body).toContain('this.gesture?.kind === "region"');
  });

  it("finishes a dragged second corner only while that corner is still waiting", () => {
    expect(SCENE_SOURCE).toContain('region?.mode === "second-point" && this.pointRegion && touchEnd !== "ignored"');
  });

  it("keeps one-finger look while browsing to the overlay, so touch without it picks as before", () => {
    expect(SCENE_SOURCE).toContain("if (!this.editing && useVirtualInputStore.getState().overlayMounted) {");
  });

  it("offers 编辑布局 only where the overlay can open its editor, and never strands the latch", () => {
    expect(SETTINGS_SOURCE).toContain("if (props.virtualLayoutEditable !== true) return;");
    expect(SETTINGS_SOURCE).toContain("disabled={!layoutEditable}");
    expect(APP_SOURCE).toContain("virtualLayoutEditable={virtualControlsShown}");
    expect(APP_SOURCE).toContain("if (!virtualControlsShown && virtualLayoutEditing) useVirtualInputStore.getState().setLayoutEditing(false);");
    expect(APP_SOURCE).toContain("virtualControlsShown ? <VirtualControls");
  });

  it("lists the 虚拟按键 help only where the overlay exists", async () => {
    const { shortcutSections } = await import("../ui/shortcuts");
    const { DEFAULT_SHORTCUT_BINDINGS } = await import("../state/shortcutStore");
    const ids = (shown: boolean) => shortcutSections(DEFAULT_SHORTCUT_BINDINGS, "touch", shown).map((section) => section.id);
    expect(ids(false)).not.toContain("touch-virtual");
    expect(ids(true)).toContain("touch-virtual");
    expect(APP_SOURCE).toContain("shortcutSections(shortcutBindings, inputInterfaceMode, virtualControlsShown)");
  });
});

describe("second review fixes", () => {
  const SCENE_SOURCE = readFileSync(resolve(process.cwd(), "src/scene/SceneController.ts"), "utf8");

  function key(code: string, keyName: string, target: EventTarget | null) {
    return { code, key: keyName, altKey: false, ctrlKey: false, metaKey: false, target };
  }

  it("lets a focused virtual button keep its own Space and Enter, and nothing else", () => {
    const button = document.createElement("button");
    button.dataset.virtualControl = "undo";
    document.body.append(button);
    // Its own activation keys: the guard leaves the default (the click) alone.
    expect(isActivationKey(" ")).toBe(true);
    expect(isActivationKey("Enter")).toBe(true);
    expect(suppressesBrowserDefault(key("Space", " ", button))).toBe(false);
    // Arrows still cannot scroll the page out from under the viewport.
    expect(suppressesBrowserDefault(key("ArrowUp", "ArrowUp", button))).toBe(true);
    // A non-button virtual surface (the stick) does not press anything.
    const stick = document.createElement("div");
    stick.dataset.virtualControl = "move-stick";
    document.body.append(stick);
    expect(suppressesBrowserDefault(key("Space", " ", stick))).toBe(true);
  });

  it("boosts only while the overlay is mounted, read by the scene itself", () => {
    expect(virtualBoostActive({ boost: true, overlayMounted: true })).toBe(true);
    expect(virtualBoostActive({ boost: true, overlayMounted: false })).toBe(false);
    expect(virtualBoostActive({ boost: false, overlayMounted: true })).toBe(false);
    // Seeded at construction and kept in step by the store subscription, so a
    // rebuilt controller starts boosted without the overlay re-sending it.
    expect(SCENE_SOURCE).toContain("this.virtualBoost = virtualBoostActive(useVirtualInputStore.getState());");
    expect(SCENE_SOURCE).toContain("if (boost !== this.virtualBoost) this.setVirtualBoost(boost);");
  });

  it("shares one modal check between the keyboard guard and the virtual buttons", () => {
    expect(modalOpen()).toBe(false);
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    expect(modalOpen()).toBe(true);
    expect(viewportKeyboardBlocked(null)).toBe(true);
  });

  it("lets 聚焦 follow the viewer pick only", () => {
    expect(APP_SOURCE).toContain("canFocus: !editing && (selectedActor !== null || viewPickedIds.length > 0),");
  });
});
