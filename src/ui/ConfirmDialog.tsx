// 中文：应用内确认弹窗，替代 window.confirm，可列出多条待确认明细。
import { useEffect, useRef } from "react";
import { AlertTriangle, X } from "lucide-react";
import { useConfirmStore } from "../state/confirmStore";
import { isPrimaryButton } from "./pointerGuards";

/**
 * The app's confirmation dialog, in place of the browser's.
 *
 * `window.confirm` was doing this job, and doing two things wrong: it is
 * chrome, announcing "localhost:5173 显示" above a question about a map file,
 * and it can only ever be one line of text -- so a delete of six files had to
 * describe itself in prose. This lists them.
 *
 * Mounted once, at the app's root, and driven from `confirmStore`: the flows
 * that ask are not components, and threading a callback from the panel that
 * deletes a file up to the shell that draws dialogs would be a protocol for
 * something the store already does.
 */
export function ConfirmDialog() {
  const request = useConfirmStore((state) => state.open);
  const answer = useConfirmStore((state) => state.answer);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  /** Whatever had the focus when the question arrived. */
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!request) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // 中文：危险操作默认聚焦“取消”，避免残留的回车误确认；关闭时把焦点还给触发元素。
    // A destructive question opens with the focus on 取消, so the Enter that
    // was already on its way to whatever raised the dialog cannot answer it.
    // The safe answer is the one that costs a click to change your mind about.
    const initial = request.danger ? cancelRef.current : confirmRef.current;
    initial?.focus();
    return () => {
      // And back where it came from on the way out. Without this the focus
      // falls to the body, and the row, the field or the tree that raised the
      // question stops hearing the keyboard -- so the next press does nothing
      // at all, which reads as the app having quietly seized up.
      const previous = returnFocusRef.current;
      if (previous?.isConnected) previous.focus();
    };
  }, [request]);

  if (!request) return null;

  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (isPrimaryButton(event)) answer(false); }}>
    <section
      className={`map-dialog confirm-dialog${request.danger ? " is-danger" : ""}`}
      role="alertdialog"
      aria-modal="true"
      aria-label={request.title}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        // 中文：在此阻止冒泡，Escape 只关闭弹窗，不会清空下层选择。
        // Stopped here: Escape means "not this dialog", not "clear the
        // selection in whatever is behind it".
        event.stopPropagation();
        answer(false);
      }}
    >
      <header className="dialog-header">
        <div><h2>{request.title}</h2></div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={() => answer(false)}><X size={18} /></button>
      </header>
      <div className="confirm-body">
        <p className="confirm-message">
          {request.danger ? <AlertTriangle className="confirm-icon" size={17} aria-hidden="true" /> : null}
          <span>{request.message}</span>
        </p>
        {request.details?.length
          ? <ul className="confirm-details">{request.details.map((detail) => <li key={detail} title={detail}>{detail}</li>)}</ul>
          : null}
        {request.note ? <p className="confirm-note">{request.note}</p> : null}
      </div>
      <footer className="dialog-footer">
        <button ref={cancelRef} className="secondary-command" type="button" onClick={() => answer(false)}>{request.cancelLabel ?? "取消"}</button>
        <button
          ref={confirmRef}
          className={`primary-command${request.danger ? " is-danger" : ""}`}
          type="button"
          onClick={() => answer(true)}
        >{request.confirmLabel ?? "确定"}</button>
      </footer>
    </section>
  </div>;
}
