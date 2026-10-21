// 中文：轻量上下文帮助气泡：悬停/聚焦临时显示，点击可固定，兼容触屏。
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CircleHelp } from "lucide-react";

export const CONTEXT_HELP_OPEN_SELECTOR = '[data-context-help-open="true"]';

interface ContextHelpProps {
  label: string;
  children: ReactNode;
  className?: string;
}

/**
 * Compact contextual help for controls that should not show their long-form
 * explanation all the time. Hover and keyboard focus are transient; clicking
 * pins the explanation so the same interaction also works on touch screens.
 */
export function ContextHelp({ label, children, className = "" }: ContextHelpProps) {
  const tooltipId = useId();
  const rootRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [pinned, setPinned] = useState(false);

  const close = (): void => {
    setPinned(false);
    setVisible(false);
  };

  useEffect(() => {
    if (!visible) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) close();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [visible]);

  return <span
    ref={rootRef}
    className={`context-help${visible ? " is-open" : ""}${className ? ` ${className}` : ""}`}
    data-context-help-open={visible ? "true" : "false"}
    onMouseEnter={() => setVisible(true)}
    onMouseLeave={() => {
      if (!pinned) setVisible(false);
    }}
    onFocus={() => setVisible(true)}
    onBlur={(event) => {
      if (!pinned && !event.currentTarget.contains(event.relatedTarget)) setVisible(false);
    }}
  >
    <button
      className="context-help-trigger"
      type="button"
      aria-label={label}
      aria-expanded={visible}
      aria-controls={tooltipId}
      aria-describedby={visible ? tooltipId : undefined}
      onClick={() => {
        // 中文：点击切换“固定”状态，触屏无悬停时靠它查看说明。
        const next = !pinned;
        setPinned(next);
        setVisible(next);
      }}
    >
      <CircleHelp size={15} aria-hidden="true" />
    </button>
    {visible ? <span className="context-help-tooltip" id={tooltipId} role="tooltip">
      {children}
    </span> : null}
  </span>;
}
