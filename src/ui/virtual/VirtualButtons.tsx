// 中文：离散虚拟按键——点按/连发按钮、上升下降、锁存开关、速度与微调方向盘。
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { Minus, Plus } from "lucide-react";
import { NUDGE_PAD_COMMANDS } from "./virtualControlCatalog";
import type {
  PlacedRect,
  VirtualCameraHost,
  VirtualControlDefinition,
  VirtualControlId,
} from "./virtualControlTypes";
import type { ShortcutCommandId } from "../../state/shortcutStore";
import { isActivationKey } from "../keyboardGuards";
import {
  classNames,
  controlBoxStyle,
  controlIcon,
  elementCentre,
  isSynthesisedActivation,
  useAutoRepeat,
  usePress,
} from "./virtualControlPress";

/** How often the 速度 readout re-reads the camera while nothing is pressed. */
const SPEED_POLL_MS = 1_000;

export interface VirtualPressButtonProps {
  /** Written to `data-virtual-control`; a control id, or the layout editor's own chrome. */
  controlId: VirtualControlId | "layout";
  className: string;
  ariaLabel: string;
  disabled?: boolean;
  repeat?: boolean;
  style?: CSSProperties;
  children?: ReactNode;
  /** Runs once on activation, then with repeat=true on each auto-repeat tick. */
  run(repeat: boolean, element: HTMLElement | null): void;
}

/** Scrollable panels wait for a native click so a swipe cancels activation. */
export function VirtualClickButton({
  controlId,
  className,
  ariaLabel,
  disabled = false,
  style,
  children,
  run,
}: Omit<VirtualPressButtonProps, "repeat">) {
  return <button
    type="button"
    className={classNames(className, disabled && "is-disabled")}
    style={style}
    aria-label={ariaLabel}
    aria-disabled={disabled || undefined}
    data-virtual-control={controlId}
    onKeyDown={(event) => {
      if (isActivationKey(event.key)) event.stopPropagation();
    }}
    onClick={(event) => {
      if (!disabled) run(false, event.currentTarget);
    }}
  >{children}</button>;
}

/**
 * The shared discrete button.
 *
 * Actions fire on `pointerdown` so a tap is never delayed by the browser's
 * click synthesis, which is why `onClick` only acts on `detail === 0` — the
 * shape a keyboard or assistive activation arrives in.
 */
export function VirtualPressButton({
  controlId,
  className,
  ariaLabel,
  disabled = false,
  repeat = false,
  style,
  children,
  run,
}: VirtualPressButtonProps) {
  const elementRef = useRef<HTMLButtonElement | null>(null);
  const { start, stop } = useAutoRepeat((repeating) => run(repeating, elementRef.current), repeat);
  const { pressed, handlers } = usePress({ disabled, onPress: start, onRelease: stop });

  const onClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (disabled || !isSynthesisedActivation(event.detail)) return;
    run(false, elementRef.current);
  };

  return <button
    type="button"
    ref={elementRef}
    className={classNames(className, pressed && "is-pressed", disabled && "is-disabled")}
    style={style}
    aria-label={ariaLabel}
    aria-disabled={disabled || undefined}
    data-virtual-control={controlId}
    {...handlers}
    onClick={onClick}
  >{children}</button>;
}

export interface VirtualActionButtonProps {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  disabled: boolean;
  /** `repeat` is true for every tick after the hold delay. */
  run(repeat: boolean, element: HTMLElement | null): void;
}

/** `tap` controls: one command per press, optionally auto-repeating. */
export function VirtualTapButton({ definition, rect, opacity, disabled, run }: VirtualActionButtonProps) {
  return <VirtualPressButton
    controlId={definition.id}
    className="virtual-control virtual-control--square"
    ariaLabel={definition.description}
    disabled={disabled}
    repeat={Boolean(definition.repeat)}
    style={controlBoxStyle(rect, opacity)}
    run={run}
  >
    <span className="virtual-control-icon" aria-hidden="true">{controlIcon(definition.id)}</span>
    <span className="virtual-control-label">{definition.label}</span>
  </VirtualPressButton>;
}

export interface VirtualHoldButtonProps {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  disabled: boolean;
  onHold(vertical: 1 | -1, held: boolean): void;
}

/**
 * `hold` controls (fly up / fly down).
 *
 * There is no keyboard activation path here on purpose: a momentary control
 * has nothing to do with a single click, and the keyboard already has Space
 * and Shift+Space on desktop.
 */
export function VirtualHoldButton({ definition, rect, opacity, disabled, onHold }: VirtualHoldButtonProps) {
  const vertical = definition.vertical ?? 1;
  const { pressed, handlers } = usePress({
    disabled,
    onPress: () => onHold(vertical, true),
    onRelease: () => onHold(vertical, false),
  });

  return <button
    type="button"
    className={classNames("virtual-control virtual-control--round", pressed && "is-pressed", disabled && "is-disabled")}
    style={controlBoxStyle(rect, opacity)}
    aria-label={definition.description}
    aria-disabled={disabled || undefined}
    data-virtual-control={definition.id}
    {...handlers}
  >
    <span className="virtual-control-icon" aria-hidden="true">{controlIcon(definition.id)}</span>
    <span className="virtual-control-label">{definition.label}</span>
  </button>;
}

export interface VirtualToggleButtonProps {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  disabled: boolean;
  on: boolean;
  onToggle(): void;
}

/** `toggle` controls: a latch standing in for a key a phone does not have. */
export function VirtualToggleButton({ definition, rect, opacity, disabled, on, onToggle }: VirtualToggleButtonProps) {
  const { pressed, handlers } = usePress({ disabled, onPress: onToggle });

  const onClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (disabled || !isSynthesisedActivation(event.detail)) return;
    onToggle();
  };

  const icon = controlIcon(definition.id);
  return <button
    type="button"
    className={classNames(
      "virtual-control virtual-control--round",
      pressed && "is-pressed",
      on && "is-active",
      disabled && "is-disabled",
    )}
    style={controlBoxStyle(rect, opacity)}
    aria-label={definition.description}
    aria-pressed={on}
    aria-disabled={disabled || undefined}
    data-virtual-control={definition.id}
    {...handlers}
    onClick={onClick}
  >
    {icon ? <span className="virtual-control-icon" aria-hidden="true">{icon}</span> : null}
    <span className="virtual-control-label">{definition.label}</span>
  </button>;
}

export interface VirtualSpeedControlProps {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  disabled: boolean;
  host: MutableRefObject<VirtualCameraHost | null>;
}

/** `speed`: two halves stepping the camera's travel speed, with a readout. */
export function VirtualSpeedControl({ definition, rect, opacity, disabled, host }: VirtualSpeedControlProps) {
  const [speed, setSpeed] = useState<number | null>(() => readSpeed(host));

  // A slow poll keeps the readout honest when the wheel, a shortcut or a
  // reset changes the speed behind the overlay's back.
  useEffect(() => {
    const timer = setInterval(() => setSpeed(readSpeed(host)), SPEED_POLL_MS);
    return () => clearInterval(timer);
  }, [host]);

  const step = (steps: number): void => {
    host.current?.nudgeCameraSpeed(steps);
    setSpeed(readSpeed(host));
  };

  return <div
    className={classNames("virtual-control virtual-control--square virtual-speed", disabled && "is-disabled")}
    style={controlBoxStyle(rect, opacity)}
    role="group"
    aria-label={definition.description}
    data-virtual-control={definition.id}
  >
    <VirtualPressButton
      controlId={definition.id}
      className="virtual-speed-step"
      ariaLabel="降低飞行速度"
      disabled={disabled}
      repeat={Boolean(definition.repeat)}
      run={() => step(-1)}
    ><Minus size={16} /></VirtualPressButton>
    <span className="virtual-speed-readout">{speed === null ? "—" : speed}</span>
    <VirtualPressButton
      controlId={definition.id}
      className="virtual-speed-step"
      ariaLabel="提高飞行速度"
      disabled={disabled}
      repeat={Boolean(definition.repeat)}
      run={() => step(1)}
    ><Plus size={16} /></VirtualPressButton>
  </div>;
}

function readSpeed(host: MutableRefObject<VirtualCameraHost | null>): number | null {
  const current = host.current?.speed;
  return typeof current === "number" && Number.isFinite(current) ? Math.round(current) : null;
}

export interface VirtualNudgePadProps {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  disabled: boolean;
  run(command: ShortcutCommandId, repeat: boolean): void;
}

/** Grid slot of each nudge direction: forward/back on the centre column, up/down on the right. */
const NUDGE_SLOTS: Readonly<Record<string, { row: number; column: number }>> = {
  "editor-move-forward": { row: 1, column: 2 },
  "editor-move-up": { row: 1, column: 3 },
  "editor-move-left": { row: 2, column: 1 },
  "editor-move-right": { row: 2, column: 3 },
  "editor-move-backward": { row: 3, column: 2 },
  "editor-move-down": { row: 3, column: 3 },
};

/** `dpad`: the six one-cell nudges, auto-repeating like a held arrow key. */
export function VirtualNudgePad({ definition, rect, opacity, disabled, run }: VirtualNudgePadProps) {
  return <div
    className={classNames("virtual-control virtual-control--square virtual-dpad", disabled && "is-disabled")}
    style={controlBoxStyle(rect, opacity)}
    role="group"
    aria-label={definition.description}
    data-virtual-control={definition.id}
  >
    {NUDGE_PAD_COMMANDS.map((entry) => {
      const slot = NUDGE_SLOTS[entry.command];
      return <VirtualPressButton
        key={entry.command}
        controlId={definition.id}
        className="virtual-dpad-button"
        ariaLabel={entry.description}
        disabled={disabled}
        repeat={Boolean(definition.repeat)}
        style={{ gridRow: slot.row, gridColumn: slot.column }}
        run={(repeat) => run(entry.command, repeat)}
      >{entry.label}</VirtualPressButton>;
    })}
  </div>;
}

export interface VirtualPanelButtonProps {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  disabled: boolean;
  open: boolean;
  onOpen(): void;
}

/** `tools` and `more`: open their panel on press, close it on a second press. */
export function VirtualPanelButton({ definition, rect, opacity, disabled, open, onOpen }: VirtualPanelButtonProps) {
  const { pressed, handlers } = usePress({ disabled, onPress: onOpen });

  const onClick = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    if (disabled || !isSynthesisedActivation(event.detail)) return;
    onOpen();
  };

  return <button
    type="button"
    className={classNames(
      "virtual-control virtual-control--round",
      pressed && "is-pressed",
      open && "is-active",
      disabled && "is-disabled",
    )}
    style={controlBoxStyle(rect, opacity)}
    aria-label={definition.description}
    aria-expanded={open}
    aria-disabled={disabled || undefined}
    data-virtual-control={definition.id}
    {...handlers}
    onClick={onClick}
  >
    <span className="virtual-control-icon" aria-hidden="true">{controlIcon(definition.id)}</span>
    <span className="virtual-control-label">{definition.label}</span>
  </button>;
}

/** Client-space centre of a control, for the 菜单 button's context menu point. */
export function controlCentrePoint(element: HTMLElement | null, rect: PlacedRect): { x: number; y: number } {
  if (!element) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  const centre = elementCentre(element, rect);
  return { x: centre.x, y: centre.y };
}
