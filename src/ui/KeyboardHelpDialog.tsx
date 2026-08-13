import { useEffect, useRef } from "react";
import { Keyboard, X } from "lucide-react";
import { useViewPreferencesStore } from "../state/viewPreferencesStore";
import { isPrimaryButton } from "./pointerGuards";
import { shouldOpenShortcutHelp, type ShortcutSection } from "./shortcuts";

interface KeyboardHelpDialogProps {
  open: boolean;
  sections: readonly ShortcutSection[];
  onClose(): void;
}

/** The complete keyboard and pointer reference, reached globally with F2. */
export function KeyboardHelpDialog({ open, sections, onClose }: KeyboardHelpDialogProps) {
  const dialogRef = useRef<HTMLElement>(null);
  const showShortcutHints = useViewPreferencesStore((state) => state.showShortcutHints);
  const setShowShortcutHints = useViewPreferencesStore((state) => state.setShowShortcutHints);
  useEffect(() => {
    if (!open) return;
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape" || shouldOpenShortcutHelp(event)) {
        event.preventDefault();
        // Other dialogs and floating menus also listen on `window`. Stop them
        // on the same target so one press dismisses only the topmost help layer.
        event.stopImmediatePropagation();
        onClose();
        return;
      }
      if (event.target instanceof Node && dialogRef.current?.contains(event.target)) return;
      // A focus escape must not turn a help-page key into a viewport command.
      event.preventDefault();
      event.stopImmediatePropagation();
      dialogRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      returnFocus?.focus({ preventScroll: true });
    };
  }, [open, onClose]);

  if (!open) return null;
  return <div
    className="modal-backdrop shortcut-help-backdrop"
    role="presentation"
    onMouseDown={(event) => { if (isPrimaryButton(event)) onClose(); }}
  >
    <section
      className="shortcut-help-dialog"
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="shortcut-help-title"
      data-shortcut-help="true"
      tabIndex={-1}
      // Controls inside the dialog keep their own Enter/Space behavior, while
      // the scene's window-level keyboard handlers never receive the event.
      onKeyDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <header className="dialog-header">
        <div className="shortcut-help-title">
          <Keyboard size={18} aria-hidden="true" />
          <h2 id="shortcut-help-title">键位大全</h2>
        </div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={onClose}><X size={18} /></button>
      </header>
      <label className="shortcut-hint-preference">
        <span>显示右下角键位提示</span>
        <input
          className="setting-checkbox"
          type="checkbox"
          checked={showShortcutHints}
          onChange={(event) => setShowShortcutHints(event.target.checked)}
        />
      </label>
      <div className="shortcut-help-body">
        {sections.map((section) => <section className="shortcut-help-section" key={section.id}>
          <h3>{section.title}</h3>
          <dl className="shortcut-help-list">
            {section.entries.map((item) => <div key={item.id}>
              <dt>{item.keys.map((key) => <kbd key={key}>{key}</kbd>)}</dt>
              <dd><strong>{item.action}</strong>{item.note ? <small>{item.note}</small> : null}</dd>
            </div>)}
          </dl>
        </section>)}
      </div>
      <footer className="dialog-footer shortcut-help-footer">
        <span><kbd>F2</kbd> 打开或关闭键位大全</span>
        <button className="primary-command" type="button" onClick={onClose}>完成</button>
      </footer>
    </section>
  </div>;
}
