// 中文：角落里的轻量提示，不拦截指针，用于自动保存等非阻塞反馈。
import { Check } from "lucide-react";

/** A short-lived line of feedback: what just happened, or what is happening. */
export interface ToastNotice {
  text: string;
  /** Still running: draws a spinner and stays up until it is replaced. */
  pending?: boolean;
}

/**
 * The quiet channel.
 *
 * For things worth saying and not worth interrupting for -- an autosave that
 * landed, say. It never takes the pointer (`pointer-events: none` in the
 * stylesheet), so it cannot come between a click and the viewport however
 * badly it is timed, and it says its piece in the corner the errors already
 * use rather than over the map.
 */
export function Toast({ notice }: { notice: ToastNotice | null }) {
  if (!notice) return null;
  return <div className={`app-toast${notice.pending ? " is-pending" : ""}`} role="status" aria-live="polite">
    <span className="app-toast-mark" aria-hidden="true">
      {notice.pending ? <span className="app-toast-spinner" /> : <Check size={14} />}
    </span>
    <span>{notice.text}</span>
  </div>;
}
