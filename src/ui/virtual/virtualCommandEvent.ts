// 中文：编辑命令的事件形状——键盘事件本身，或虚拟按键构造的替身（无键码，修饰键取自锁存）。

/**
 * The part of a key press the editor's command handler reads.
 *
 * A real `KeyboardEvent` satisfies it as it is. A virtual button builds one
 * with no key at all -- so no binding-specific branch can mistake it for a
 * physical key -- and its modifiers taken from the on-screen latches. It is a
 * plain object rather than a synthetic `KeyboardEvent` on purpose: a
 * dispatched key event would flip the input vocabulary back to desktop and be
 * swallowed by the focus guard of the very button that sent it.
 */
export type EditorCommandEvent = Pick<
  KeyboardEvent,
  "code" | "key" | "repeat" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "preventDefault"
>;

export function virtualCommandEvent(
  repeat: boolean,
  latches: { shift: boolean; ctrl: boolean },
): EditorCommandEvent {
  return {
    code: "",
    key: "",
    repeat,
    shiftKey: latches.shift,
    ctrlKey: latches.ctrl,
    metaKey: false,
    altKey: false,
    preventDefault: () => undefined,
  };
}
