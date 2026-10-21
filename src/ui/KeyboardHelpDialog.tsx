// 中文：键位/触控操作参考面板，支持录制新键位与冲突检测。
import { useEffect, useRef, useState } from "react";
import { Hand, Keyboard, Pencil, RotateCcw, X } from "lucide-react";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  shortcutBindingConflicts,
  shortcutBindingFromEvent,
  useShortcutStore,
  type ShortcutCommandId,
} from "../state/shortcutStore";
import { useViewPreferencesStore } from "../state/viewPreferencesStore";
import { isPrimaryButton } from "./pointerGuards";
import { shouldOpenShortcutHelp, type ShortcutSection } from "./shortcuts";
import { useInputInterfaceMode } from "./inputInterface";

interface KeyboardHelpDialogProps {
  open: boolean;
  sections: readonly ShortcutSection[];
  onClose(): void;
}

function conflictMessage(
  conflicts: readonly ShortcutCommandId[],
  sections: readonly ShortcutSection[],
  prefix = "键位冲突",
): string {
  const entries = sections.flatMap((section) => section.entries);
  const actions = conflicts.map((command) => entries.find((entry) => entry.command === command)?.action ?? command);
  return `${prefix}：已用于“${actions.join("”、“")}”，请按其他键位`;
}

/** Complete reference for the active desktop or touch input vocabulary. */
export function KeyboardHelpDialog({ open, sections, onClose }: KeyboardHelpDialogProps) {
  const dialogRef = useRef<HTMLElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [editing, setEditing] = useState(false);
  const [capturing, setCapturing] = useState<ShortcutCommandId | null>(null);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const bindings = useShortcutStore((state) => state.bindings);
  const setBinding = useShortcutStore((state) => state.setBinding);
  const resetBinding = useShortcutStore((state) => state.resetBinding);
  const resetAll = useShortcutStore((state) => state.resetAll);
  const showShortcutHints = useViewPreferencesStore((state) => state.showShortcutHints);
  const setShowShortcutHints = useViewPreferencesStore((state) => state.setShowShortcutHints);
  const inputMode = useInputInterfaceMode();
  useEffect(() => {
    if (!open) return;
    // 中文：打开时记录原焦点并移入对话框，关闭时归还。
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      returnFocusRef.current?.focus({ preventScroll: true });
      returnFocusRef.current = null;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (capturing) {
        // 中文：录制中吞掉所有键事件，避免同时触发视口快捷键。
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.repeat) return;
        if (event.code === "Escape") {
          setCapturing(null);
          setCaptureError(null);
          return;
        }
        const binding = shortcutBindingFromEvent(event, capturing);
        if (!binding) return;
        const conflicts = shortcutBindingConflicts(capturing, binding, bindings);
        if (conflicts.length) {
          setCaptureError(conflictMessage(conflicts, sections));
          return;
        }
        setBinding(capturing, binding);
        setCapturing(null);
        setCaptureError(null);
        return;
      }
      if (event.key === "Escape" || shouldOpenShortcutHelp(event, bindings)) {
        event.preventDefault();
        // Other dialogs and floating menus also listen on `window`. Stop them
        // on the same target so one press dismisses only the topmost help layer.
        event.stopImmediatePropagation();
        onClose();
        return;
      }
      if (event.target instanceof Node && dialogRef.current?.contains(event.target)) return;
      // 中文：焦点逃逸时拉回对话框，防止按键落到视口。
      // A focus escape must not turn a help-page key into a viewport command.
      event.preventDefault();
      event.stopImmediatePropagation();
      dialogRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [bindings, capturing, onClose, open, sections, setBinding]);

  useEffect(() => {
    if (open) return;
    setEditing(false);
    setCapturing(null);
    setCaptureError(null);
  }, [open]);

  useEffect(() => {
    if (inputMode === "desktop") return;
    setEditing(false);
    setCapturing(null);
    setCaptureError(null);
  }, [inputMode]);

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
          {inputMode === "touch" ? <Hand size={18} aria-hidden="true" /> : <Keyboard size={18} aria-hidden="true" />}
          <h2 id="shortcut-help-title">{inputMode === "touch" ? "触控操作" : "键位设置"}</h2>
        </div>
        <div className="shortcut-help-header-actions">
          {inputMode === "desktop" ? <button
            className={`table-command${editing ? " is-active" : ""}`}
            type="button"
            aria-pressed={editing}
            onClick={() => { setEditing((value) => !value); setCapturing(null); }}
          ><Pencil size={14} />{editing ? "结束编辑" : "编辑键位"}</button> : null}
          <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={onClose}><X size={18} /></button>
        </div>
      </header>
      <label className="shortcut-hint-preference">
        <span>显示右下角{inputMode === "touch" ? "触控" : "键位"}提示</span>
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
            {section.entries.map((item) => <div className={capturing === item.command ? "is-capturing" : undefined} key={item.id}>
              <dt>
                {editing && item.command
                  ? <button
                    className="shortcut-binding-button"
                    type="button"
                    title={`修改“${item.action}”的键位`}
                    aria-label={`修改“${item.action}”的键位`}
                    onClick={() => { setCapturing(item.command ?? null); setCaptureError(null); }}
                  >{capturing === item.command
                    ? <span>请按新键位</span>
                    : item.keys.map((key) => <kbd key={key}>{key}</kbd>)}</button>
                  : item.keys.map((key) => <kbd key={key}>{key}</kbd>)}
                {editing && item.command ? <button
                  className="shortcut-reset-button"
                  type="button"
                  title="恢复默认键位"
                  aria-label={`恢复“${item.action}”的默认键位`}
                  onClick={() => {
                    const command = item.command as ShortcutCommandId;
                    const conflicts = DEFAULT_SHORTCUT_BINDINGS[command]
                      .flatMap((binding) => shortcutBindingConflicts(command, binding, bindings));
                    if (conflicts.length) {
                      setCapturing(command);
                      setCaptureError(conflictMessage([...new Set(conflicts)], sections, "默认键位冲突"));
                      return;
                    }
                    resetBinding(command);
                    setCapturing(null);
                    setCaptureError(null);
                  }}
                ><RotateCcw size={13} /></button> : null}
              </dt>
              <dd>
                <strong>{item.action}</strong>
                {item.note ? <small>{item.note}</small> : null}
                {capturing === item.command && captureError
                  ? <small className="shortcut-binding-conflict" role="alert">{captureError}</small>
                  : null}
              </dd>
            </div>)}
          </dl>
        </section>)}
      </div>
      <footer className="dialog-footer shortcut-help-footer">
        {inputMode === "desktop" && editing
          ? <button className="secondary-command" type="button" onClick={() => { resetAll(); setCapturing(null); setCaptureError(null); }}>恢复全部默认</button>
          : <span>{inputMode === "touch" ? "查看当前触控操作" : "查看和调整当前键位"}</span>}
        <button className="primary-command" type="button" onClick={onClose}>完成</button>
      </footer>
    </section>
  </div>;
}
