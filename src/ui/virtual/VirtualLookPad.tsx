// 中文：视角触控板——按像素增量转动视角，手指可移出触控板继续转动。
import { useCallback, useRef, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import { Crosshair } from "lucide-react";
import type { PlacedRect, VirtualCameraHost, VirtualControlDefinition } from "./virtualControlTypes";
import { classNames, controlBoxStyle, usePress } from "./virtualControlPress";

export interface VirtualLookPadProps {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  disabled: boolean;
  host: MutableRefObject<VirtualCameraHost | null>;
  /** Reported on press and release; the overlay counts every held camera control. */
  onCameraHold(held: boolean): void;
}

/**
 * Relative look surface.
 *
 * Only the delta between moves matters, so the captured pointer may leave the
 * pad and keep turning the view — the same behaviour as a mouse right-drag
 * that leaves the window.
 */
export function VirtualLookPad({ definition, rect, opacity, disabled, host, onCameraHold }: VirtualLookPadProps) {
  const lastRef = useRef<{ x: number; y: number } | null>(null);

  const remember = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    lastRef.current = { x: event.clientX, y: event.clientY };
  }, []);

  const { pressed, handlers } = usePress({
    disabled,
    onPress: (event) => {
      remember(event);
      // A thumb turning the view leaves the other hand free to rest on the
      // canvas, exactly as the move stick does; that finger must not edit.
      onCameraHold(true);
    },
    onDrag: (event) => {
      const last = lastRef.current;
      if (!last) return;
      const deltaX = event.clientX - last.x;
      const deltaY = event.clientY - last.y;
      lastRef.current = { x: event.clientX, y: event.clientY };
      if (deltaX === 0 && deltaY === 0) return;
      host.current?.virtualLook(deltaX, deltaY);
    },
    onRelease: () => {
      lastRef.current = null;
      onCameraHold(false);
    },
  });

  return <div
    className={classNames("virtual-pad", pressed && "is-pressed", disabled && "is-disabled")}
    style={controlBoxStyle(rect, opacity)}
    role="application"
    aria-label={definition.description}
    data-virtual-control={definition.id}
    {...handlers}
  >
    <div className="virtual-pad-ring" aria-hidden="true" />
    <div className="virtual-pad-crosshair" aria-hidden="true"><Crosshair size={20} /></div>
    <span className="virtual-pad-caption" aria-hidden="true">{definition.label}</span>
  </div>;
}
