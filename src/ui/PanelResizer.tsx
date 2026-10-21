// 中文：侧栏宽度拖拽手柄：宽度取指针到面板左边缘的距离，避免漂移。
import { useCallback, useState } from "react";
import { WORKSPACE_MAX_WIDTH, WORKSPACE_MIN_WIDTH } from "../state/workspaceStore";
import { isPrimaryButton } from "./pointerGuards";

interface PanelResizerProps {
  /** The panel being sized; its left edge is the origin of the drag. */
  panelRef: React.RefObject<HTMLElement>;
  width: number;
  onWidthChange(width: number): void;
}

/**
 * The drag handle on a side panel's trailing edge.
 *
 * Width is derived from the pointer's distance to the panel's own left edge
 * rather than from a movement delta, so a drag that outruns the pointer events
 * -- or one that starts after the panel has been re-laid-out -- lands where the
 * cursor is instead of drifting.
 */
export function PanelResizer({ panelRef, width, onWidthChange }: PanelResizerProps) {
  const [dragging, setDragging] = useState(false);

  const resizeTo = useCallback((clientX: number) => {
    const bounds = panelRef.current?.getBoundingClientRect();
    if (bounds) onWidthChange(clientX - bounds.left);
  }, [onWidthChange, panelRef]);

  return <div
    className={`workspace-resizer${dragging ? " is-dragging" : ""}`}
    role="separator"
    aria-orientation="vertical"
    aria-label="调整侧边栏宽度"
    aria-valuenow={width}
    aria-valuemin={WORKSPACE_MIN_WIDTH}
    aria-valuemax={WORKSPACE_MAX_WIDTH}
    tabIndex={0}
    onPointerDown={(event) => {
      // A resize is a left drag and nothing else. The strip is six pixels of
      // the page's full height, so it collects stray presses of every button,
      // and the right one is already busy turning the camera.
      // 中文：只响应左键拖拽，右键留给相机操作。
      if (!isPrimaryButton(event)) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }}
    onPointerMove={(event) => { if (dragging) resizeTo(event.clientX); }}
    // Capture is dropped implicitly by pointerup and pointercancel alike, so
    // this is the one place a drag can end. Ending it on pointerup alone left a
    // cancelled drag running, and the panel then followed a pointer with no
    // button held down.
    onLostPointerCapture={() => setDragging(false)}
    onKeyDown={(event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      // 中文：键盘方向键每次调整 16px，便于无鼠标操作。
      event.preventDefault();
      onWidthChange(width + (event.key === "ArrowRight" ? 16 : -16));
    }}
  />;
}
