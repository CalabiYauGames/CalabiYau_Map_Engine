import { Keyboard } from "lucide-react";
import type { ShortcutEntry } from "./shortcuts";
import { useViewPreferencesStore } from "../state/viewPreferencesStore";

interface ContextShortcutHintsProps {
  items: readonly ShortcutEntry[];
  onOpen(): void;
}

/** A short, state-aware subset of the full F2 reference over the viewport. */
export function ContextShortcutHints({ items, onOpen }: ContextShortcutHintsProps) {
  const visible = useViewPreferencesStore((state) => state.showShortcutHints);
  if (!visible) return null;
  return <aside className="viewport-shortcuts" aria-label="当前可操作键位">
    <div className="viewport-shortcut-items">
      {items.map((item) => <span className="viewport-shortcut" key={item.id} title={item.action}>
        <span className="viewport-shortcut-keys">{item.keys.map((key) => <kbd key={key}>{key}</kbd>)}</span>
        <span className="viewport-shortcut-label">{item.action}</span>
      </span>)}
    </div>
    <button type="button" className="viewport-shortcut-help" title="查看键位大全 (F2)" onClick={onOpen}>
      <Keyboard size={14} aria-hidden="true" />
      <kbd>F2</kbd>
      <span>全部键位</span>
    </button>
  </aside>;
}
