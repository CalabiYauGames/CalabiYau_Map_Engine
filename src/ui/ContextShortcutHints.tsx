// 中文：视口底部的当前可用快捷键提示，触控模式改为手势提示。
import { Hand, Keyboard } from "lucide-react";
import type { ShortcutEntry } from "./shortcuts";
import { shortcutLabel, useShortcutStore } from "../state/shortcutStore";
import { useViewPreferencesStore } from "../state/viewPreferencesStore";
import { useInputInterfaceMode } from "./inputInterface";

interface ContextShortcutHintsProps {
  items: readonly ShortcutEntry[];
  onOpen(): void;
}

/** A short, state-aware subset of the full F1 reference over the viewport. */
export function ContextShortcutHints({ items, onOpen }: ContextShortcutHintsProps) {
  const bindings = useShortcutStore((state) => state.bindings);
  const visible = useViewPreferencesStore((state) => state.showShortcutHints);
  const inputMode = useInputInterfaceMode();
  const helpLabel = shortcutLabel("help", bindings);
  if (!visible) return null;
  return <aside className="viewport-shortcuts" aria-label={inputMode === "touch" ? "当前触控操作" : "当前可操作键位"}>
    <div className="viewport-shortcut-items">
      {items.map((item) => <span className="viewport-shortcut" key={item.id} title={item.action}>
        <span className="viewport-shortcut-keys">{item.keys.map((key) => <kbd key={key}>{key}</kbd>)}</span>
        <span className="viewport-shortcut-label">{item.action}</span>
      </span>)}
    </div>
    <button
      type="button"
      className="viewport-shortcut-help"
      title={inputMode === "touch" ? "查看全部触控操作" : `查看键位 (${helpLabel})`}
      onClick={onOpen}
    >
      {inputMode === "touch" ? <Hand size={14} aria-hidden="true" /> : <Keyboard size={14} aria-hidden="true" />}
      {inputMode === "desktop" ? <kbd>{helpLabel}</kbd> : null}
      <span>{inputMode === "touch" ? "触控操作" : "全部键位"}</span>
    </button>
  </aside>;
}
