import { create } from "zustand";
import { persist } from "zustand/middleware";

// 中文：快捷键仓库——命令到按键绑定的映射、冲突校验与标签生成。

// 中文：单个按键绑定，使用 KeyboardEvent.code 以便跨键盘布局生效。
export interface ShortcutBinding {
  /** `KeyboardEvent.code`, so a binding follows the physical key across layouts. */
  code: string;
  /** Ctrl on Windows/Linux and Command on macOS. */
  primary: boolean;
  alt: boolean;
  shift: boolean;
}

const bind = (code: string, options: Partial<Omit<ShortcutBinding, "code">> = {}): ShortcutBinding => ({
  code,
  primary: options.primary ?? false,
  alt: options.alt ?? false,
  shift: options.shift ?? false,
});

/** Commands backed by keyboard handlers. Pointer gestures remain reference-only. */
// 中文：所有可绑定命令的默认按键；同一命令可有多个绑定。
export const DEFAULT_SHORTCUT_BINDINGS = {
  help: [bind("F1")],
  "edit-mode": [bind("KeyE", { primary: true })],
  home: [bind("Home")],
  "viewer-focus": [bind("KeyF")],
  "camera-forward": [bind("KeyW")],
  "camera-left": [bind("KeyA")],
  "camera-backward": [bind("KeyS")],
  "camera-right": [bind("KeyD")],
  "camera-up": [bind("Space")],
  "camera-down": [bind("AltLeft")],
  "camera-boost": [bind("ShiftLeft"), bind("ShiftRight")],
  "tool-select": [bind("Digit1")],
  "tool-place": [bind("Digit2")],
  "tool-transform": [bind("Digit3")],
  "tool-paint": [bind("Digit4")],
  "tool-erase": [bind("Digit5")],
  "tool-connect": [bind("Digit6")],
  "transform-translate": [bind("KeyQ")],
  "transform-rotate": [bind("KeyE")],
  "transform-scale": [bind("KeyR")],
  "editor-undo": [bind("KeyZ", { primary: true })],
  "editor-redo": [bind("KeyY", { primary: true }), bind("KeyZ", { primary: true, shift: true })],
  "editor-save": [bind("KeyS", { primary: true })],
  "editor-copy": [bind("KeyC", { primary: true })],
  "editor-cut": [bind("KeyX", { primary: true })],
  "editor-paste": [bind("KeyV", { primary: true })],
  "editor-duplicate": [bind("KeyD", { primary: true })],
  "editor-delete": [bind("Delete"), bind("Backspace")],
  "editor-cancel": [bind("Escape")],
  "editor-rotate-clockwise": [bind("KeyR")],
  "editor-rotate-counterclockwise": [bind("KeyR", { shift: true })],
  "editor-move-left": [bind("ArrowLeft")],
  "editor-move-right": [bind("ArrowRight")],
  "editor-move-forward": [bind("ArrowUp")],
  "editor-move-backward": [bind("ArrowDown")],
  "editor-move-up": [bind("PageUp")],
  "editor-move-down": [bind("PageDown")],
  "selection-drill": [bind("KeyC")],
  "selection-parameters": [bind("KeyG")],
  "tower-module-settings": [bind("KeyV")],
  "region-apply": [bind("Enter"), bind("NumpadEnter")],
  "tree-open": [bind("Enter")],
  "tree-rename": [bind("F2")],
  "tree-delete": [bind("Delete")],
  "tree-clear": [bind("Escape")],
  "tree-cut": [bind("KeyX", { primary: true })],
  "tree-copy": [bind("KeyC", { primary: true })],
  "tree-paste": [bind("KeyV", { primary: true })],
  "tree-all": [bind("KeyA", { primary: true })],
} as const satisfies Record<string, readonly ShortcutBinding[]>;

// 中文：命令 ID 联合类型与完整绑定表类型。
export type ShortcutCommandId = keyof typeof DEFAULT_SHORTCUT_BINDINGS;
export type ShortcutBindings = Record<ShortcutCommandId, readonly ShortcutBinding[]>;

const COMMAND_IDS = Object.keys(DEFAULT_SHORTCUT_BINDINGS) as ShortcutCommandId[];
const HOLD_COMMANDS = new Set<ShortcutCommandId>([
  "camera-forward", "camera-left", "camera-backward", "camera-right",
  "camera-up", "camera-down", "camera-boost",
  "selection-drill",
]);
const MODIFIER_CODES = new Set([
  "AltLeft", "AltRight", "ControlLeft", "ControlRight", "MetaLeft", "MetaRight", "ShiftLeft", "ShiftRight",
]);
const HOLD_RESERVED_CODES = new Set(["ControlLeft", "ControlRight", "MetaLeft", "MetaRight"]);
const BROWSER_RESERVED_CODES = new Set(["F11", "F12", "Tab"]);
const OPTIONAL_MIGRATED_COMMANDS = new Set<ShortcutCommandId>([
  "selection-drill", "selection-parameters", "tower-module-settings",
]);

function cloneDefaults(): ShortcutBindings {
  return Object.fromEntries(COMMAND_IDS.map((id) => [id, DEFAULT_SHORTCUT_BINDINGS[id].map((binding) => ({ ...binding }))])) as unknown as ShortcutBindings;
}

function validBinding(value: unknown): value is ShortcutBinding {
  if (!value || typeof value !== "object") return false;
  const binding = value as Partial<ShortcutBinding>;
  return typeof binding.code === "string" && binding.code.length > 0
    && typeof binding.primary === "boolean" && typeof binding.alt === "boolean" && typeof binding.shift === "boolean";
}

// 中文：清理持久化绑定：补上新命令默认值并修正冲突。
export function sanitizeShortcutBindings(value: unknown): ShortcutBindings {
  const result = cloneDefaults();
  if (!value || typeof value !== "object") return result;
  const incoming = value as Partial<Record<ShortcutCommandId, unknown>>;
  for (const id of COMMAND_IDS) {
    const bindings = incoming[id];
    if (Array.isArray(bindings)
      && (bindings.length > 0 || OPTIONAL_MIGRATED_COMMANDS.has(id))
      && bindings.every(validBinding)) {
      result[id] = bindings.map((binding) => ({ ...binding }));
    }
  }
  return repairShortcutBindingConflicts(result);
}

export interface ShortcutKeystroke {
  code: string;
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

function eventCode(event: Pick<ShortcutKeystroke, "code" | "key">): string {
  if (event.code) return event.code;
  if (/^F\d{1,2}$/.test(event.key)) return event.key;
  if (event.key.length === 1 && /[a-z]/i.test(event.key)) return `Key${event.key.toUpperCase()}`;
  return event.key;
}

function effectiveModifiers(event: ShortcutKeystroke, code: string): Pick<ShortcutBinding, "primary" | "alt" | "shift"> {
  return {
    primary: code.startsWith("Control") || code.startsWith("Meta") ? false : event.ctrlKey || event.metaKey,
    alt: code.startsWith("Alt") ? false : event.altKey,
    shift: code.startsWith("Shift") ? false : event.shiftKey,
  };
}

// 中文：事件归一化为 code，并计算不考虑修饰键自身的有效修饰符。
export function shortcutMatches(
  event: ShortcutKeystroke,
  command: ShortcutCommandId,
  bindings: ShortcutBindings = useShortcutStore.getState().bindings,
  options: { ignoreModifiers?: boolean } = {},
): boolean {
  const code = eventCode(event);
  const modifiers = effectiveModifiers(event, code);
  return bindings[command].some((binding) => binding.code === code && (
    options.ignoreModifiers
    || (binding.primary === modifiers.primary && binding.alt === modifiers.alt && binding.shift === modifiers.shift)
  ));
}

export function shortcutUsesCode(command: ShortcutCommandId, code: string, bindings = useShortcutStore.getState().bindings): boolean {
  return bindings[command].some((binding) => binding.code === code);
}

function sameBinding(left: ShortcutBinding, right: ShortcutBinding): boolean {
  return left.code === right.code
    && left.primary === right.primary
    && left.alt === right.alt
    && left.shift === right.shift;
}

/**
 * Commands that already own a replacement chord.
 *
 * Some defaults deliberately overlap across mutually exclusive contexts (for
 * example editor and file-tree clipboard commands). Keep those established
 * pairs valid, while rejecting new overlaps introduced by editing.
 */
// 中文：检查某绑定是否与其它命令冲突，默认成对重叠予以保留。
export function shortcutBindingConflicts(
  command: ShortcutCommandId,
  binding: ShortcutBinding,
  bindings: ShortcutBindings = useShortcutStore.getState().bindings,
): ShortcutCommandId[] {
  return COMMAND_IDS.filter((other) => {
    if (other === command || !bindings[other].some((current) => sameBinding(current, binding))) return false;
    const isDefaultPair = DEFAULT_SHORTCUT_BINDINGS[command].some((current) => sameBinding(current, binding))
      && DEFAULT_SHORTCUT_BINDINGS[other].some((current) => sameBinding(current, binding));
    const isLegacyHelpPair = sameBinding(binding, OLD_HELP_DEFAULT)
      && new Set([command, other]).size === 2
      && [command, other].includes("help")
      && [command, other].includes("tree-rename");
    return !isDefaultPair && !isLegacyHelpPair;
  });
}

// 中文：迭代修复绑定表：冲突时重置非默认一侧为默认值。
function repairShortcutBindingConflicts(bindings: ShortcutBindings): ShortcutBindings {
  const repaired = Object.fromEntries(COMMAND_IDS.map((command) => [
    command,
    bindings[command].map((binding) => ({ ...binding })),
  ])) as unknown as ShortcutBindings;
  for (let pass = 0; pass < COMMAND_IDS.length; pass += 1) {
    let collision: { left: ShortcutCommandId; right: ShortcutCommandId; binding: ShortcutBinding } | null = null;
    for (let leftIndex = 0; leftIndex < COMMAND_IDS.length && !collision; leftIndex += 1) {
      const left = COMMAND_IDS[leftIndex];
      for (let rightIndex = leftIndex + 1; rightIndex < COMMAND_IDS.length && !collision; rightIndex += 1) {
        const right = COMMAND_IDS[rightIndex];
        const binding = repaired[left].find((candidate) => (
          repaired[right].some((other) => sameBinding(candidate, other))
          && shortcutBindingConflicts(left, candidate, repaired).includes(right)
        ));
        if (binding) collision = { left, right, binding };
      }
    }
    if (!collision) return repaired;

    const leftIsDefault = DEFAULT_SHORTCUT_BINDINGS[collision.left].some((binding) => sameBinding(binding, collision.binding));
    const rightIsDefault = DEFAULT_SHORTCUT_BINDINGS[collision.right].some((binding) => sameBinding(binding, collision.binding));
    const reset = rightIsDefault && !leftIsDefault ? collision.left : collision.right;
    repaired[reset] = DEFAULT_SHORTCUT_BINDINGS[reset].map((binding) => ({ ...binding }));
  }
  return repaired;
}

/** Capture one replacement chord. Movement commands intentionally stay single physical keys. */
// 中文：从键盘事件捕获一个绑定；移动类命令只接受单个物理键。
export function shortcutBindingFromEvent(event: ShortcutKeystroke, command: ShortcutCommandId): ShortcutBinding | null {
  const code = eventCode(event);
  if (!code || BROWSER_RESERVED_CODES.has(code)) return null;
  if (HOLD_COMMANDS.has(command) && HOLD_RESERVED_CODES.has(code)) return null;
  if (!HOLD_COMMANDS.has(command) && MODIFIER_CODES.has(code)) return null;
  if (HOLD_COMMANDS.has(command)) return bind(code);
  return { code, ...effectiveModifiers(event, code) };
}

const CODE_LABELS: Readonly<Record<string, string>> = {
  AltLeft: "左 Alt", AltRight: "右 Alt", Backspace: "Backspace", ControlLeft: "左 Ctrl", ControlRight: "右 Ctrl",
  Delete: "Delete", Enter: "Enter", Escape: "Esc", MetaLeft: "左 Command", MetaRight: "右 Command",
  NumpadEnter: "小键盘 Enter", PageDown: "PageDown", PageUp: "PageUp", ShiftLeft: "左 Shift", ShiftRight: "右 Shift",
  Space: "Space", ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓",
};

function codeLabel(code: string): string {
  if (CODE_LABELS[code]) return CODE_LABELS[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return `小键盘 ${code.slice(6)}`;
  return code;
}

// 中文：将绑定格式化为界面展示文本，如「Ctrl+Shift+Z」。
export function shortcutBindingLabel(binding: ShortcutBinding): string {
  const parts: string[] = [];
  if (binding.primary) parts.push("Ctrl");
  if (binding.alt) parts.push("Alt");
  if (binding.shift) parts.push("Shift");
  parts.push(codeLabel(binding.code));
  return parts.join("+");
}

export function shortcutLabels(command: ShortcutCommandId, bindings: ShortcutBindings): string[] {
  return bindings[command].map(shortcutBindingLabel);
}

export function shortcutLabel(command: ShortcutCommandId, bindings = useShortcutStore.getState().bindings): string {
  return shortcutLabels(command, bindings).join(" / ");
}

interface ShortcutState {
  bindings: ShortcutBindings;
  setBinding(command: ShortcutCommandId, binding: ShortcutBinding): void;
  resetBinding(command: ShortcutCommandId): void;
  resetAll(): void;
}

const OLD_HELP_DEFAULT: ShortcutBinding = bind("F2");

function isOldHelpDefault(value: unknown): boolean {
  return Array.isArray(value)
    && value.length === 1
    && validBinding(value[0])
    && sameBinding(value[0], OLD_HELP_DEFAULT);
}

/**
 * The number keys the three middle tools had before 变换器 moved up to third.
 *
 * Only a binding still equal to one of these is moved to the new default: a
 * key the user chose themselves stays where they put it.
 */
const TOOL_KEYS_BEFORE_V4: ReadonlyArray<readonly [ShortcutCommandId, ShortcutBinding]> = [
  ["tool-paint", bind("Digit3")],
  ["tool-erase", bind("Digit4")],
  ["tool-transform", bind("Digit5")],
];

function holdsOnly(entries: unknown, binding: ShortcutBinding): boolean {
  return Array.isArray(entries) && entries.length === 1 && validBinding(entries[0]) && sameBinding(entries[0], binding);
}

/** Add newer defaults without rewriting user-chosen bindings. */
// 中文：按版本迁移旧绑定，补入新命令而不覆盖用户自定值。
export function migrateShortcutState(persistedState: unknown, version: number): unknown {
  if (version >= 4 || !persistedState || typeof persistedState !== "object") return persistedState;
  const state = persistedState as { bindings?: unknown };
  if (!state.bindings || typeof state.bindings !== "object") return persistedState;
  const bindings = state.bindings as Record<string, unknown>;
  const migrated = Object.fromEntries(Object.entries(bindings).map(([command, entries]) => [
    command,
    Array.isArray(entries) ? entries.map((entry) => validBinding(entry) ? { ...entry } : entry) : entries,
  ])) as Record<string, unknown>;
  let changed = false;
  const usedByLegacyCommand = (binding: ShortcutBinding, except: string): boolean => Object.entries(bindings)
    .some(([command, entries]) => command !== except
      && Array.isArray(entries)
      && entries.some((entry) => validBinding(entry) && sameBinding(entry, binding)));

  if (version < 2) {
    if (isOldHelpDefault(bindings.help)
      && !usedByLegacyCommand(DEFAULT_SHORTCUT_BINDINGS.help[0], "help")) {
      migrated.help = DEFAULT_SHORTCUT_BINDINGS.help.map((binding) => ({ ...binding }));
      changed = true;
    }
    for (const command of ["selection-parameters", "tower-module-settings"] as const) {
      if (command in bindings) continue;
      const defaults = DEFAULT_SHORTCUT_BINDINGS[command];
      migrated[command] = defaults.some((binding) => usedByLegacyCommand(binding, command))
        ? []
        : defaults.map((binding) => ({ ...binding }));
      changed = true;
    }
  }
  if (version < 3 && !("selection-drill" in bindings)) {
    const defaults = DEFAULT_SHORTCUT_BINDINGS["selection-drill"];
    migrated["selection-drill"] = defaults.some((binding) => usedByLegacyCommand(binding, "selection-drill"))
      ? []
      : defaults.map((binding) => ({ ...binding }));
    changed = true;
  }
  if (version < 4) {
    // Moved as a set, and only if the result is collision-free: a half-moved
    // trio could leave two tools on one key, and conflict repair would then
    // reset a binding the user did choose.
    const moved = TOOL_KEYS_BEFORE_V4.filter(([command, before]) => holdsOnly(bindings[command], before));
    if (moved.length > 0) {
      const next = { ...migrated };
      for (const [command] of moved) next[command] = DEFAULT_SHORTCUT_BINDINGS[command].map((binding) => ({ ...binding }));
      const collides = moved.some(([command]) => DEFAULT_SHORTCUT_BINDINGS[command].some((binding) => Object.entries(next)
        .some(([other, entries]) => other !== command
          && Array.isArray(entries)
          && entries.some((entry) => validBinding(entry) && sameBinding(entry, binding)))));
      if (!collides) {
        Object.assign(migrated, next);
        changed = true;
      }
    }
  }
  if (!changed) return persistedState;
  return {
    ...state,
    bindings: migrated,
  };
}

// 中文：快捷键仓库；写入前阻止新冲突，持久化后整体清理。
export const useShortcutStore = create<ShortcutState>()(
  persist(
    (set) => ({
      bindings: cloneDefaults(),
      setBinding: (command, binding) => set((state) => shortcutBindingConflicts(command, binding, state.bindings).length
        ? state
        : { bindings: { ...state.bindings, [command]: [{ ...binding }] } }),
      resetBinding: (command) => set((state) => {
        const defaults = DEFAULT_SHORTCUT_BINDINGS[command];
        if (defaults.some((binding) => shortcutBindingConflicts(command, binding, state.bindings).length)) return state;
        return { bindings: { ...state.bindings, [command]: defaults.map((binding) => ({ ...binding })) } };
      }),
      resetAll: () => set({ bindings: cloneDefaults() }),
    }),
    {
      name: "map-engine.shortcuts.v1",
      version: 4,
      migrate: migrateShortcutState,
      partialize: (state) => ({ bindings: state.bindings }),
      merge: (persisted, current) => ({
        ...current,
        bindings: sanitizeShortcutBindings((persisted as Partial<ShortcutState> | undefined)?.bindings),
      }),
    },
  ),
);
