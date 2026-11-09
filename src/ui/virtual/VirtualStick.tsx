// 中文：移动摇杆——固定圆心，旋钮跟随手指并以死区换算成相机移动向量。
import { useCallback, useRef, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";
import { Move } from "lucide-react";
import type { PlacedRect, VirtualCameraHost, VirtualControlDefinition } from "./virtualControlTypes";
import {
  classNames,
  controlBoxStyle,
  elementCentre,
  STICK_DEAD_ZONE,
  STICK_RADIUS_RATIO,
  usePress,
} from "./virtualControlPress";

export interface VirtualStickProps {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  disabled: boolean;
  host: MutableRefObject<VirtualCameraHost | null>;
  /** Reported on press and release; the overlay counts every held camera control. */
  onCameraHold(held: boolean): void;
}

/**
 * The analog travel control.
 *
 * Every pointermove writes the knob through `ref.style.transform` instead of
 * React state: at 120 Hz a state update per move would re-render the whole
 * overlay and lose frames the camera needs.
 */
export function VirtualStick({ definition, rect, opacity, disabled, host, onCameraHold }: VirtualStickProps) {
  const knobRef = useRef<HTMLDivElement | null>(null);
  const heldRef = useRef(false);

  const apply = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (!heldRef.current) return;
    // Measured on every move rather than once at press: a rotation, the soft
    // keyboard or a dock appearing can move the box under a held thumb, and a
    // centre cached at press would then saturate the vector in a direction
    // unrelated to where the thumb sits on the stick it can see.
    const frame = elementCentre(event.currentTarget, rect);
    const radius = Math.max(1, Math.min(frame.width, frame.height) * STICK_RADIUS_RATIO);
    const dx = event.clientX - frame.x;
    const dy = event.clientY - frame.y;
    const distance = Math.hypot(dx, dy);
    const travel = Math.min(distance, radius);
    const unitX = distance > 0 ? dx / distance : 0;
    const unitY = distance > 0 ? dy / distance : 0;
    const knob = knobRef.current;
    if (knob) knob.style.transform = `translate(${unitX * travel}px, ${unitY * travel}px)`;
    const normalised = travel / radius;
    const magnitude = normalised <= STICK_DEAD_ZONE
      ? 0
      : (normalised - STICK_DEAD_ZONE) / (1 - STICK_DEAD_ZONE);
    // Screen up is forward, so z takes the negated vertical component.
    host.current?.setVirtualMove(unitX * magnitude, -unitY * magnitude);
  }, [host, rect]);

  const { pressed, handlers } = usePress({
    disabled,
    onPress: (event) => {
      heldRef.current = true;
      // While a camera control is held a new finger on the canvas turns the
      // view instead of editing, so a resting thumb can never place or erase.
      onCameraHold(true);
      apply(event);
    },
    onDrag: apply,
    onRelease: () => {
      heldRef.current = false;
      const knob = knobRef.current;
      if (knob) knob.style.transform = "translate(0px, 0px)";
      host.current?.setVirtualMove(0, 0);
      onCameraHold(false);
    },
  });

  return <div
    className={classNames("virtual-stick", pressed && "is-pressed", disabled && "is-disabled")}
    style={controlBoxStyle(rect, opacity)}
    role="application"
    aria-label={definition.description}
    data-virtual-control={definition.id}
    {...handlers}
  >
    <div className="virtual-stick-knob" ref={knobRef} aria-hidden="true"><Move size={16} /></div>
    <span className="virtual-stick-caption" aria-hidden="true">{definition.label}</span>
  </div>;
}
