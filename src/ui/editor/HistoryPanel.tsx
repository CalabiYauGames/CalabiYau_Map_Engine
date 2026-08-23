import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { GripHorizontal, History as HistoryIcon } from "lucide-react";
import type { EditCounts, EditorHistoryTimelineEntry } from "../../editor/model";

const VIEWPORT_MARGIN = 8;
const DOCK_SNAP_DISTANCE = 32;
const DRAG_THRESHOLD = 3;
const KEYBOARD_MOVE = 16;

export interface HistoryPanelBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface HistoryPanelPosition {
  left: number;
  top: number;
  width: number;
}

export function clampHistoryPanelPosition(
  bounds: HistoryPanelBounds,
  viewportWidth: number,
  viewportHeight: number,
  margin = VIEWPORT_MARGIN,
): HistoryPanelPosition {
  const usableWidth = Math.max(1, viewportWidth - margin * 2);
  const usableHeight = Math.max(1, viewportHeight - margin * 2);
  const width = Math.min(Math.max(1, bounds.width), usableWidth);
  const height = Math.min(Math.max(1, bounds.height), usableHeight);
  return {
    left: Math.max(margin, Math.min(bounds.left, viewportWidth - width - margin)),
    top: Math.max(margin, Math.min(bounds.top, viewportHeight - height - margin)),
    width,
  };
}

export function shouldDockHistoryPanel(
  position: Pick<HistoryPanelPosition, "left" | "top">,
  dockTarget: Pick<HistoryPanelPosition, "left" | "top">,
  threshold = DOCK_SNAP_DISTANCE,
): boolean {
  return Math.abs(position.left - dockTarget.left) <= threshold
    && Math.abs(position.top - dockTarget.top) <= threshold;
}

interface DragState {
  pointerId: number;
  clientX: number;
  clientY: number;
  bounds: HistoryPanelBounds;
  dockTarget: HistoryPanelPosition;
}

export interface HistoryPanelProps {
  dockRef: RefObject<HTMLElement | null>;
  timeline: readonly EditorHistoryTimelineEntry[];
  cursor: number;
  disabled: boolean;
  counts: EditCounts | null;
  onJump(cursor: number): void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kibibytes = bytes / 1024;
  return `${kibibytes < 10 ? kibibytes.toFixed(1) : Math.round(kibibytes)} KiB`;
}

function entrySummary(entry: EditorHistoryTimelineEntry): string {
  if (entry.kind === "origin") return "最早可恢复状态";
  const changes: string[] = [];
  if (entry.actorChangeCount > 0) changes.push(`${entry.actorChangeCount} 个物件`);
  if (entry.selectionChanged) changes.push("选区");
  if (entry.linksChanged) changes.push("连接");
  return `${changes.join(" · ") || "状态变更"} · ${formatBytes(entry.byteSize)}`;
}

function dockTarget(panel: DOMRect, height: number): HistoryPanelPosition {
  return { left: panel.left, top: panel.bottom - height, width: panel.width };
}

/** The retained undo/redo branch, docked in the editor or floating over the viewport. */
export function HistoryPanel(props: HistoryPanelProps) {
  const descriptionId = useId();
  const rootRef = useRef<HTMLElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const [floating, setFloating] = useState<HistoryPanelPosition | null>(null);

  const currentBounds = (): HistoryPanelBounds | null => {
    const bounds = rootRef.current?.getBoundingClientRect();
    return bounds ? {
      left: bounds.left,
      top: bounds.top,
      width: bounds.width,
      height: bounds.height,
    } : null;
  };

  const floatAt = (left: number, top: number): void => {
    const bounds = currentBounds();
    if (!bounds) return;
    setFloating(clampHistoryPanelPosition(
      { ...bounds, left, top },
      window.innerWidth,
      window.innerHeight,
    ));
  };

  useEffect(() => {
    const onResize = (): void => setFloating((current) => {
      if (!current) return null;
      const height = rootRef.current?.getBoundingClientRect().height ?? 1;
      return clampHistoryPanelPosition(
        { ...current, height },
        window.innerWidth,
        window.innerHeight,
      );
    });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const style: CSSProperties | undefined = floating
    ? { left: floating.left, top: floating.top, width: floating.width }
    : undefined;
  const commandCount = Math.max(0, props.timeline.length - 1);

  return <footer
    className={`editor-history-panel${floating ? " is-floating" : " is-docked"}`}
    style={style}
    ref={rootRef}
    aria-label="历史操作记录"
  >
    <div className="editor-history-header">
      <button
        type="button"
        className="editor-history-handle"
        aria-describedby={descriptionId}
        title={floating ? "拖动面板；按 Home 或 Escape 停靠到底部" : "拖动历史记录到任意位置"}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const bounds = currentBounds();
          const panel = props.dockRef.current?.getBoundingClientRect();
          if (!bounds || !panel) return;
          dragRef.current = {
            pointerId: event.pointerId,
            clientX: event.clientX,
            clientY: event.clientY,
            bounds,
            dockTarget: dockTarget(panel, bounds.height),
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          event.preventDefault();
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          const dx = event.clientX - drag.clientX;
          const dy = event.clientY - drag.clientY;
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
          const next = clampHistoryPanelPosition(
            { ...drag.bounds, left: drag.bounds.left + dx, top: drag.bounds.top + dy },
            window.innerWidth,
            window.innerHeight,
          );
          setFloating(shouldDockHistoryPanel(next, drag.dockTarget) ? null : next);
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          dragRef.current = null;
          event.currentTarget.releasePointerCapture?.(event.pointerId);
        }}
        onLostPointerCapture={() => { dragRef.current = null; }}
        onKeyDown={(event) => {
          if ((event.key === "Home" || event.key === "Escape") && floating) {
            event.preventDefault();
            setFloating(null);
            return;
          }
          const step = event.shiftKey ? 1 : KEYBOARD_MOVE;
          const delta = event.key === "ArrowLeft" ? [-step, 0]
            : event.key === "ArrowRight" ? [step, 0]
              : event.key === "ArrowUp" ? [0, -step]
                : event.key === "ArrowDown" ? [0, step]
                  : null;
          if (!delta) return;
          event.preventDefault();
          const bounds = currentBounds();
          if (bounds) floatAt(bounds.left + delta[0], bounds.top + delta[1]);
        }}
      >
        <GripHorizontal size={14} aria-hidden="true" />
        <HistoryIcon size={14} aria-hidden="true" />
        <span>历史记录</span>
      </button>
      <span className="editor-history-position" aria-live="polite">
        {props.cursor}/{commandCount} · {floating ? "浮动" : "已停靠"}
      </span>
      {floating ? <button
        type="button"
        className="editor-history-dock"
        onClick={() => setFloating(null)}
        title="吸附回编辑器底部"
      >停靠</button> : null}
    </div>

    <p className="visually-hidden" id={descriptionId}>
      拖动此标题可移动面板；方向键移动，Home 或 Escape 停靠。双击历史状态，或聚焦后按 Enter 跳转。
    </p>

    <dl className="editor-counts">
      <div><dt>新增</dt><dd>{props.counts?.added ?? 0}</dd></div>
      <div><dt>删除</dt><dd>{props.counts?.removed ?? 0}</dd></div>
      <div><dt>修改</dt><dd>{props.counts?.modified ?? 0}</dd></div>
    </dl>

    {commandCount === 0
      ? <div className="editor-history-empty" role="status">
        <strong>还没有历史操作</strong>
        <span>完成编辑后，操作会按时间顺序显示在这里。</span>
      </div>
      : <ol className="editor-history-list" aria-label="可恢复的历史状态">
        {props.timeline.map((entry) => {
          const current = entry.cursor === props.cursor;
          const blocked = props.disabled || current;
          const activate = (): void => { if (!blocked) props.onJump(entry.cursor); };
          return <li
            className={`${current ? "is-current" : entry.cursor > props.cursor ? "is-future" : "is-past"}`}
            key={entry.cursor}
          >
            <button
              type="button"
              className="editor-history-entry"
              aria-current={current ? "step" : undefined}
              aria-disabled={blocked}
              title={current ? "当前状态" : props.disabled ? "请先结束当前编辑操作" : "双击跳转到此状态"}
              onDoubleClick={activate}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                activate();
              }}
            >
              <span className="editor-history-index">{entry.cursor}</span>
              <span className="editor-history-copy">
                <strong>{entry.label}</strong>
                <small>{entrySummary(entry)}</small>
              </span>
              {current ? <span className="editor-history-current">当前</span> : null}
            </button>
          </li>;
        })}
      </ol>}
  </footer>;
}
