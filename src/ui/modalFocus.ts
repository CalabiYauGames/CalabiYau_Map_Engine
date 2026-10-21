// 中文：模态框内的 Tab 焦点循环，防止焦点逃出对话框。
const FOCUSABLE = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/** Cycle Tab inside a section-based modal. Returns true when it took the key. */
export function containModalTab(event: KeyboardEvent, dialog: HTMLElement | null): boolean {
  if (event.key !== "Tab" || !dialog) return false;
  const controls = [...dialog.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => (
    !element.hidden && element.getAttribute("aria-hidden") !== "true"
  ));
  const first = controls[0] ?? dialog;
  const last = controls.at(-1) ?? dialog;
  const active = document.activeElement;
  const target = !dialog.contains(active) || active === dialog
    ? event.shiftKey ? last : first
    : event.shiftKey && active === first
      ? last
      : !event.shiftKey && active === last ? first : null;
  if (!target) return false;
  event.preventDefault();
  event.stopImmediatePropagation();
  target.focus({ preventScroll: true });
  return true;
}
