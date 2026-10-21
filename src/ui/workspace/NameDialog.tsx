// 中文：单字段命名弹窗（新建文件夹/项目、重命名），边输入边校验。
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { isPrimaryButton } from "../pointerGuards";

interface NameDialogProps {
  title: string;
  label: string;
  initialValue: string;
  /**
   * How much of the initial value to preselect.
   *
   * A rename opens with the stem selected and `.data` left alone, the way every
   * file manager does it: the extension is not what is being changed, and a
   * fully selected name is one keystroke away from losing it.
   */
  selectionEnd?: number;
  confirmLabel: string;
  /** Shown under the field: what a name will produce, or what it must satisfy. */
  hint?: React.ReactNode;
  busy?: boolean;
  validate(value: string): string | null;
  onSubmit(value: string): void;
  onClose(): void;
}

/**
 * The one-field modal behind 新建文件夹, 新建项目 and 重命名.
 *
 * Validation runs as it is typed rather than on submit, because every rule it
 * enforces is about a character that is already on screen -- a name is rejected
 * where it was typed, not after the click that was supposed to create the file.
 */
export function NameDialog(props: NameDialogProps) {
  const [value, setValue] = useState(props.initialValue);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    // Where the focus was, so it can be put back: without this it falls to the
    // body when the dialog closes, and the tree that opened it stops hearing
    // the keyboard until something is clicked again.
    // 中文：记录并恢复原焦点；重命名时只选中主文件名，保留扩展名。
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    input.focus();
    input.setSelectionRange(0, props.selectionEnd ?? props.initialValue.length);
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [props.initialValue, props.selectionEnd]);

  const trimmed = value.trim();
  const error = props.validate(trimmed);
  const blocked = props.busy === true || trimmed.length === 0 || error !== null;

  function submit(event: React.FormEvent): void {
    event.preventDefault();
    if (blocked) return;
    props.onSubmit(trimmed);
  }

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event)) props.onClose(); }}>
    <section className="map-dialog name-dialog" role="dialog" aria-modal="true" aria-label={props.title} onMouseDown={(event) => event.stopPropagation()}>
      <header className="dialog-header">
        <div><h2>{props.title}</h2></div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={props.onClose}><X size={18} /></button>
      </header>
      <form className="name-dialog-body" onSubmit={submit}>
        <label className="name-field">
          <span>{props.label}</span>
          <input
            ref={inputRef}
            type="text"
            value={value}
            spellCheck={false}
            autoComplete="off"
            disabled={props.busy}
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Escape") props.onClose(); }}
          />
        </label>
        {error ? <p className="name-dialog-error">{error}</p> : props.hint ? <p className="name-dialog-hint">{props.hint}</p> : null}
        <footer className="dialog-footer">
          <button className="secondary-command" type="button" disabled={props.busy} onClick={props.onClose}>取消</button>
          <button className="primary-command" type="submit" disabled={blocked}>{props.confirmLabel}</button>
        </footer>
      </form>
    </section>
  </div>;
}
