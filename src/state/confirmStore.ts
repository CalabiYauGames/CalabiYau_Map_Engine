import { create } from "zustand";

// 中文：应用内确认对话框仓库，用 Promise 取代 window.confirm。

/**
 * One question the app has to ask before doing something irreversible.
 *
 * `message` is the question; `details` is what it is about to happen to, one
 * line each, so a delete can name the files rather than counting them.
 */
// 中文：一次不可逆操作前的确认请求，含标题、说明、详情行与危险标记。
export interface ConfirmRequest {
  title: string;
  message: string;
  details?: string[];
  /** What the consequence is, when it is worth spelling out under the answer. */
  note?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive: colours the confirm button and moves the focus off it. */
  danger?: boolean;
}

// 中文：确认状态：当前展示的问题与回答入口。
interface ConfirmState {
  /** The question on screen, or null. */
  open: ConfirmRequest | null;
  ask(request: ConfirmRequest): Promise<boolean>;
  answer(confirmed: boolean): void;
}

/**
 * The resolver for the question on screen.
 *
 * Outside the store rather than in it: a function is not state anything renders
 * from, and zustand would hand it to every subscriber as a changed field.
 */
let pending: ((confirmed: boolean) => void) | null = null;

/**
 * The app's own confirmations, in place of `window.confirm`.
 *
 * A store rather than a hook so that any component can ask without threading a
 * callback down to it, and a promise rather than a callback so that the flows
 * that ask -- switching maps, deleting files -- read the way they did when the
 * browser was answering: ask, and carry on with the answer.
 *
 * `beforeunload` is the one place still left to the browser: only its own
 * dialog can hold a page that is already leaving.
 */
// 中文：确认状态仓库；新问题会顶掉旧问题，旧问题按“否”结算。
export const useConfirmStore = create<ConfirmState>((set) => ({
  open: null,
  ask(request) {
    // A second question replaces the first, which is answered "no": the newest
    // one is the one the user is looking at, and a queue of stale confirmations
    // behind it would each be answering for a click nobody remembers making.
    pending?.(false);
    return new Promise<boolean>((resolve) => {
      pending = resolve;
      set({ open: request });
    });
  },
  answer(confirmed) {
    const resolve = pending;
    pending = null;
    set({ open: null });
    resolve?.(confirmed);
  },
}));

/** Ask outside React, which is where most of these calls come from. */
// 中文：在 React 之外发起确认，供非组件流程调用。
export function askConfirm(request: ConfirmRequest): Promise<boolean> {
  return useConfirmStore.getState().ask(request);
}
