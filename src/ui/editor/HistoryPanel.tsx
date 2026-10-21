// 中文：历史记录面板：可停靠/浮动的撤销时间线，支持拖动与键盘定位。
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { ChevronDown, ChevronUp, GripHorizontal, History as HistoryIcon } from "lucide-react";
import type { EditCounts, EditorHistoryTimelineEntry } from "../../editor/model";
import { useInputInterfaceMode } from "../inputInterface";

const VIEWPORT_MARGIN = 8;
const DOCK_GAP = 8;
const DOCK_SNAP_DISTANCE = 32;
const DRAG_THRESHOLD = 3;
const KEYBOARD_MOVE = 16;

export interface HistoryPanelSafeArea {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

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

function viewportSpan(
  origin: number,
  size: number,
  startInset: number,
  endInset: number,
  margin: number,
): { start: number; end: number } {
  const safeSize = Math.max(1, size);
  const viewportEnd = origin + safeSize;
  const start = Math.min(
    viewportEnd - 1,
    Math.max(origin, origin + Math.max(0, startInset) + Math.max(0, margin)),
  );
  const end = Math.max(
    start + 1,
    Math.min(viewportEnd, viewportEnd - Math.max(0, endInset) - Math.max(0, margin)),
  );
  return { start, end };
}

export function clampHistoryPanelPosition(
  bounds: HistoryPanelBounds,
  viewportWidth: number,
  viewportHeight: number,
  margin = VIEWPORT_MARGIN,
  safeArea: Partial<HistoryPanelSafeArea> = {},
  viewportLeft = 0,
  viewportTop = 0,
): HistoryPanelPosition {
  const horizontal = viewportSpan(
    viewportLeft,
    viewportWidth,
    safeArea.left ?? 0,
    safeArea.right ?? 0,
    margin,
  );
  const vertical = viewportSpan(
    viewportTop,
    viewportHeight,
    safeArea.top ?? 0,
    safeArea.bottom ?? 0,
    margin,
  );
  const usableWidth = horizontal.end - horizontal.start;
  const usableHeight = vertical.end - vertical.start;
  const width = Math.min(Math.max(1, bounds.width), usableWidth);
  const height = Math.min(Math.max(1, bounds.height), usableHeight);
  return {
    left: Math.max(horizontal.start, Math.min(bounds.left, horizontal.end - width)),
    top: Math.max(vertical.start, Math.min(bounds.top, vertical.end - height)),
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
  target: HTMLButtonElement;
}

export interface HistoryPanelProps {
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
  if (entry.kind === "project") {
    return changes.length > 0
      ? `项目 · ${changes.join(" · ")}${entry.byteSize > 0 ? ` · ${formatBytes(entry.byteSize)}` : ""}`
      : "项目变更";
  }
  return `${changes.join(" · ") || "状态变更"} · ${formatBytes(entry.byteSize)}`;
}

/**
 * History rows are rebuilt as lightweight objects whenever their model is
 * read. Compare their visible meaning instead of the array reference so an
 * unrelated render cannot pull somebody away from an older row they chose to
 * inspect.
 */
function timelineSemanticKey(timeline: readonly EditorHistoryTimelineEntry[]): string {
  return JSON.stringify(timeline.map((entry) => [
    entry.cursor,
    entry.kind,
    entry.label,
    entry.byteSize,
    entry.actorChangeCount,
    entry.selectionChanged,
    entry.linksChanged,
  ]));
}

function dockTarget(anchor: DOMRect, panel: HistoryPanelBounds): HistoryPanelPosition {
  return {
    left: anchor.right - panel.width,
    top: anchor.top - DOCK_GAP - panel.height,
    width: panel.width,
  };
}

function cssPixels(style: CSSStyleDeclaration, property: string): number {
  const value = Number.parseFloat(style.getPropertyValue(property));
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function safeAreaInsets(element: Element | null): HistoryPanelSafeArea {
  const style = window.getComputedStyle(element ?? document.documentElement);
  return {
    top: cssPixels(style, "--history-safe-area-top"),
    right: cssPixels(style, "--history-safe-area-right"),
    bottom: cssPixels(style, "--history-safe-area-bottom"),
    left: cssPixels(style, "--history-safe-area-left"),
  };
}

function viewportMetrics(): {
  left: number;
  top: number;
  width: number;
  height: number;
} {
  const viewport = window.visualViewport;
  return viewport
    ? {
      left: viewport.offsetLeft,
      top: viewport.offsetTop,
      width: viewport.width,
      height: viewport.height,
    }
    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

function releaseDragCapture(drag: DragState): void {
  try {
    if (drag.target.hasPointerCapture?.(drag.pointerId) === false) return;
    drag.target.releasePointerCapture?.(drag.pointerId);
  } catch {
    // Pointer capture may already have been released by pointercancel or removal.
  }
}

/** The retained undo/redo branch, docked in the editor or floating over the viewport. */
export function HistoryPanel(props: HistoryPanelProps) {
  const descriptionId = useId();
  const panelId = useId();
  const anchorRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  const currentEntryRef = useRef<HTMLLIElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const locatedHistoryStateRef = useRef<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [floating, setFloating] = useState<HistoryPanelPosition | null>(null);
  const inputMode = useInputInterfaceMode();

  const clampToViewport = (bounds: HistoryPanelBounds): HistoryPanelPosition => {
    const viewport = viewportMetrics();
    return clampHistoryPanelPosition(
      bounds,
      viewport.width,
      viewport.height,
      VIEWPORT_MARGIN,
      safeAreaInsets(rootRef.current),
      viewport.left,
      viewport.top,
    );
  };

  const finishDrag = (pointerId?: number): void => {
    const drag = dragRef.current;
    if (!drag || (pointerId !== undefined && drag.pointerId !== pointerId)) return;
    dragRef.current = null;
    releaseDragCapture(drag);
  };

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
    setFloating(clampToViewport({ ...bounds, left, top }));
  };

  useEffect(() => {
    const viewport = window.visualViewport;
    const onResize = (): void => {
      finishDrag();
      setFloating((current) => {
        if (!current) return null;
        const bounds = rootRef.current?.getBoundingClientRect();
        return clampToViewport({
          ...current,
          width: bounds?.width ?? current.width,
          height: bounds?.height ?? 1,
        });
      });
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    viewport?.addEventListener("resize", onResize);
    viewport?.addEventListener("scroll", onResize);
    return () => {
      finishDrag();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
      viewport?.removeEventListener("resize", onResize);
      viewport?.removeEventListener("scroll", onResize);
    };
  }, []);

  const historyStateKey = `${props.cursor}:${timelineSemanticKey(props.timeline)}`;
  useLayoutEffect(() => {
    if (!expanded) {
      locatedHistoryStateRef.current = null;
      return;
    }
    const currentEntry = currentEntryRef.current;
    if (!currentEntry || locatedHistoryStateRef.current === historyStateKey) return;
    locatedHistoryStateRef.current = historyStateKey;
    currentEntry.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [expanded, historyStateKey]);

  const style: CSSProperties | undefined = floating
    ? { left: floating.left, top: floating.top, width: floating.width }
    : undefined;
  const commandCount = Math.max(0, props.timeline.length - 1);
  const currentEntry = props.timeline.find((entry) => entry.cursor === props.cursor)
    ?? props.timeline.at(-1);

  return <div className="editor-history-anchor">
    <button
      type="button"
      className="editor-history-summary"
      ref={anchorRef}
      aria-controls={panelId}
      aria-expanded={expanded}
      aria-label={`历史记录，当前状态：${currentEntry?.label ?? "暂无历史"}`}
      title={expanded ? "收起历史记录" : `打开历史记录；当前状态：${currentEntry?.label ?? "暂无历史"}`}
      onClick={() => {
        finishDrag();
        setFloating(null);
        setExpanded((current) => !current);
      }}
    >
      <HistoryIcon size={13} aria-hidden="true" />
      <span className="editor-history-summary-label">{currentEntry?.label ?? "暂无历史"}</span>
      <span className="editor-history-summary-position">{props.cursor}/{commandCount}</span>
      {expanded
        ? <ChevronDown size={13} aria-hidden="true" />
        : <ChevronUp size={13} aria-hidden="true" />}
    </button>

    <section
      id={panelId}
      className={`editor-history-panel${floating ? " is-floating" : " is-docked"}`}
      style={style}
      ref={rootRef}
      hidden={!expanded}
      aria-label="历史操作记录"
    >
      <div className="editor-history-header">
        <button
          type="button"
          className="editor-history-handle"
          aria-describedby={descriptionId}
          title={inputMode === "touch"
            ? floating ? "单指拖动面板；轻触停靠按钮放回右下角" : "单指拖动历史记录到任意位置"
            : floating ? "拖动面板；按 Home 或 Escape 停靠到右下角" : "拖动历史记录到任意位置"}
          onPointerDown={(event) => {
            if (event.button !== 0 || event.isPrimary === false || dragRef.current) return;
            const bounds = currentBounds();
            const anchor = anchorRef.current?.getBoundingClientRect();
            if (!bounds || !anchor) return;
            const target = event.currentTarget;
            dragRef.current = {
              pointerId: event.pointerId,
              clientX: event.clientX,
              clientY: event.clientY,
              bounds,
              dockTarget: dockTarget(anchor, bounds),
              target,
            };
            try {
              target.setPointerCapture?.(event.pointerId);
            } catch {
              // Continue while the pointer remains over the handle on older WebViews.
            }
            event.preventDefault();
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current;
            if (!drag || drag.pointerId !== event.pointerId) return;
            const dx = event.clientX - drag.clientX;
            const dy = event.clientY - drag.clientY;
            if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
            const viewport = viewportMetrics();
            const next = clampHistoryPanelPosition(
              { ...drag.bounds, left: drag.bounds.left + dx, top: drag.bounds.top + dy },
              viewport.width,
              viewport.height,
              VIEWPORT_MARGIN,
              safeAreaInsets(rootRef.current),
              viewport.left,
              viewport.top,
            );
            // 中文：靠近停靠点时自动吸附回右下角，否则转为浮动。
            setFloating(shouldDockHistoryPanel(next, drag.dockTarget) ? null : next);
            event.preventDefault();
          }}
          onPointerUp={(event) => finishDrag(event.pointerId)}
          onPointerCancel={(event) => finishDrag(event.pointerId)}
          onLostPointerCapture={(event) => {
            if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
          }}
          onKeyDown={(event) => {
            // 中文：Home/Escape 停靠，方向键移动，Shift 将步长减为 1px。
            if (event.key === "Home" || (event.key === "Escape" && floating)) {
              event.preventDefault();
              setFloating(null);
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              setExpanded(false);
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
          {props.cursor}/{commandCount} · {floating ? "浮动" : "右下角"}
        </span>
        {floating ? <button
          type="button"
          className="editor-history-dock"
          onClick={() => setFloating(null)}
          title="停靠到右下角"
        >停靠</button> : <button
          type="button"
          className="editor-history-collapse"
          onClick={() => setExpanded(false)}
          aria-label="收起历史记录"
          title="收起历史记录"
        ><ChevronDown size={14} aria-hidden="true" /></button>}
      </div>

      <p className="visually-hidden" id={descriptionId}>
        {inputMode === "touch"
          ? "单指拖动此标题可移动面板，轻触停靠按钮可放回右下角；轻触每行右侧的跳转按钮可恢复该状态。"
          : "拖动此标题可移动面板；方向键移动，Home 或 Escape 停靠。双击历史状态，或聚焦后按 Enter 跳转。"}
      </p>

      <dl className="editor-counts">
        <div><dt>新增</dt><dd>{props.counts?.added ?? 0}</dd></div>
        <div><dt>删除</dt><dd>{props.counts?.removed ?? 0}</dd></div>
        <div><dt>修改</dt><dd>{props.counts?.modified ?? 0}</dd></div>
        <div><dt>持久 Actor</dt><dd>{props.counts?.total ?? 0}</dd></div>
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
              ref={current ? currentEntryRef : undefined}
            >
              <button
                type="button"
                className="editor-history-entry"
                aria-current={current ? "step" : undefined}
                aria-disabled={blocked}
                title={current
                  ? "当前状态"
                  : props.disabled
                    ? "请先结束当前编辑操作"
                    : inputMode === "touch" ? "轻触右侧按钮跳转到此状态" : "双击跳转到此状态"}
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
              <button
                type="button"
                className="editor-history-touch-jump"
                disabled={blocked}
                aria-label={current ? `${entry.label}，当前状态` : `跳转到${entry.label}`}
                onClick={activate}
              >{current ? "当前" : "跳转"}</button>
            </li>;
          })}
        </ol>}
    </section>
  </div>;
}
