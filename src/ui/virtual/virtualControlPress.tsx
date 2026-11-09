// 中文：虚拟按键的共用按压逻辑——指针捕获、长按连发、盒子样式与图标表。
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  Building2,
  Check,
  ClipboardPaste,
  Copy,
  CopyPlus,
  Crosshair,
  Frame,
  Gauge,
  Home,
  Layers,
  Menu,
  MoreHorizontal,
  Move,
  MousePointer2,
  PanelRightOpen,
  Pencil,
  RotateCcw,
  RotateCw,
  Save,
  Scissors,
  SlidersHorizontal,
  Trash2,
  Undo2,
  Redo2,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import type { PlacedRect, VirtualControlId } from "./virtualControlTypes";
import { isActivationKey } from "../keyboardGuards";

/**
 * Hold-to-repeat timings. Long enough that a deliberate tap never repeats,
 * short enough that holding 撤销 or 微调 feels like a held keyboard key.
 */
export const REPEAT_DELAY_MS = 400;
export const REPEAT_INTERVAL_MS = 110;

/** Fraction of the travel radius ignored, so a resting thumb cannot drift. */
export const STICK_DEAD_ZONE = 0.12;
/** Knob travel as a fraction of the stick box. */
export const STICK_RADIUS_RATIO = 0.4;

export function controlBoxStyle(rect: PlacedRect, opacity: number): CSSProperties {
  return {
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    opacity,
  };
}

/** Centre of a control in client coordinates, with a jsdom-safe fallback. */
export function elementCentre(element: HTMLElement, rect: PlacedRect): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  const box = element.getBoundingClientRect();
  const width = box.width || rect.width;
  const height = box.height || rect.height;
  return { x: box.left + width / 2, y: box.top + height / 2, width, height };
}

export interface PressOptions {
  disabled?: boolean;
  onPress?(event: ReactPointerEvent<HTMLElement>): void;
  onDrag?(event: ReactPointerEvent<HTMLElement>): void;
  /**
   * The press is over. `cancelled` is true when it did not end in a release
   * of the finger -- `pointercancel`, a capture taken away, or the control
   * unmounting under it -- so a control that commits on release can revert.
   */
  onRelease?(cancelled: boolean): void;
}

export interface PressHandlers {
  onPointerDown(event: ReactPointerEvent<HTMLElement>): void;
  onPointerMove(event: ReactPointerEvent<HTMLElement>): void;
  onPointerUp(event: ReactPointerEvent<HTMLElement>): void;
  onPointerCancel(event: ReactPointerEvent<HTMLElement>): void;
  onLostPointerCapture(event: ReactPointerEvent<HTMLElement>): void;
  onKeyDown(event: ReactKeyboardEvent<HTMLElement>): void;
}

/**
 * One finger per control.
 *
 * Each control owns a single pointer id, captures it so the finger may leave
 * the box without stopping, and resets on `pointerup`, `pointercancel` and
 * `lostpointercapture` alike: whichever arrives first must leave no camera
 * input running, because on a phone there is no key-up to fall back on.
 */
export function usePress(options: PressOptions): { pressed: boolean; handlers: PressHandlers } {
  const latest = useRef(options);
  latest.current = options;
  const pointerIdRef = useRef<number | null>(null);
  const [pressed, setPressed] = useState(false);

  const finish = useCallback((cancelled: boolean) => {
    if (pointerIdRef.current === null) return;
    pointerIdRef.current = null;
    setPressed(false);
    latest.current.onRelease?.(cancelled);
  }, []);

  // Releasing on unmount matters while the layout editor replaces the live
  // controls: the finger that opened it never sends a pointerup to the button.
  useEffect(() => () => finish(true), [finish]);

  const owns = useCallback((event: ReactPointerEvent<HTMLElement>): boolean => {
    const owner = pointerIdRef.current;
    return owner === null || typeof event.pointerId !== "number" || owner === event.pointerId;
  }, []);

  const handlers = useMemo<PressHandlers>(() => ({
    onPointerDown: (event) => {
      event.preventDefault();
      // Only the primary button presses: with the overlay forced on at a desk,
      // a right-click (menu habit) or middle-click (region habit) on 删除 must
      // not delete. Touch and pen contacts always report button 0.
      if (latest.current.disabled || event.button !== 0) return;
      // A second finger on the same control is ignored rather than stealing it.
      if (pointerIdRef.current !== null) return;
      pointerIdRef.current = typeof event.pointerId === "number" ? event.pointerId : 0;
      try {
        event.currentTarget.setPointerCapture(pointerIdRef.current);
      } catch {
        // Capture is best effort; the document-level release paths still run.
      }
      setPressed(true);
      latest.current.onPress?.(event);
    },
    onPointerMove: (event) => {
      if (pointerIdRef.current === null || !owns(event)) return;
      latest.current.onDrag?.(event);
    },
    onPointerUp: (event) => {
      if (owns(event)) finish(false);
    },
    onPointerCancel: (event) => {
      if (owns(event)) finish(true);
    },
    // After a pointerup this finds nothing left to finish; arriving first, it
    // means the capture was taken away mid-press.
    onLostPointerCapture: (event) => {
      if (owns(event)) finish(true);
    },
    // The viewport keeps its keys while a virtual control has focus (see
    // `isKeyboardControl`), so the button's own activation keys are stopped
    // here, before the window listeners: one Enter, one action.
    onKeyDown: (event) => {
      if (isActivationKey(event.key)) event.stopPropagation();
    },
  }), [finish, owns]);

  return { pressed, handlers };
}

export interface AutoRepeat {
  start(): void;
  stop(): void;
}

/**
 * Run an action once on press, then repeat it while the finger stays down.
 *
 * `repeat` false still runs the action exactly once, so every discrete control
 * can share this path.
 */
export function useAutoRepeat(run: (repeat: boolean) => void, repeat: boolean): AutoRepeat {
  const runRef = useRef(run);
  runRef.current = run;
  const repeatRef = useRef(repeat);
  repeatRef.current = repeat;
  const timers = useRef<{ delay: ReturnType<typeof setTimeout> | null; interval: ReturnType<typeof setInterval> | null }>({
    delay: null,
    interval: null,
  });

  const stop = useCallback(() => {
    if (timers.current.delay !== null) clearTimeout(timers.current.delay);
    if (timers.current.interval !== null) clearInterval(timers.current.interval);
    timers.current = { delay: null, interval: null };
  }, []);

  useEffect(() => stop, [stop]);

  const start = useCallback(() => {
    stop();
    runRef.current(false);
    if (!repeatRef.current) return;
    timers.current.delay = setTimeout(() => {
      timers.current.delay = null;
      runRef.current(true);
      timers.current.interval = setInterval(() => runRef.current(true), REPEAT_INTERVAL_MS);
    }, REPEAT_DELAY_MS);
  }, [stop]);

  return { start, stop };
}

/** Keyboard and assistive activation arrives as a click with no pointer behind it. */
export function isSynthesisedActivation(detail: number): boolean {
  return detail === 0;
}

export function classNames(...parts: (string | false | null | undefined)[]): string {
  return parts.filter((part): part is string => Boolean(part)).join(" ");
}

const ICON_SIZE = 18;

/** One glyph per control, so a thumb can find a button without reading it. */
export function controlIcon(id: VirtualControlId): ReactNode {
  switch (id) {
    case "move-stick": return <Move size={ICON_SIZE} />;
    case "look-pad": return <Crosshair size={ICON_SIZE} />;
    case "fly-up": return <ArrowUp size={ICON_SIZE} />;
    case "fly-down": return <ArrowDown size={ICON_SIZE} />;
    case "boost": return <Zap size={ICON_SIZE} />;
    case "speed": return <Gauge size={14} />;
    case "home": return <Home size={ICON_SIZE} />;
    case "focus": return <Crosshair size={ICON_SIZE} />;
    case "more": return <MoreHorizontal size={ICON_SIZE} />;
    case "edit-toggle": return <Pencil size={ICON_SIZE} />;
    case "tool-picker": return <Wrench size={ICON_SIZE} />;
    case "undo": return <Undo2 size={ICON_SIZE} />;
    case "redo": return <Redo2 size={ICON_SIZE} />;
    case "delete": return <Trash2 size={ICON_SIZE} />;
    case "rotate-cw": return <RotateCw size={ICON_SIZE} />;
    case "rotate-ccw": return <RotateCcw size={ICON_SIZE} />;
    case "cancel": return <X size={ICON_SIZE} />;
    case "region-mode": return <Frame size={ICON_SIZE} />;
    case "region-apply": return <Check size={ICON_SIZE} />;
    case "drill": return <Layers size={ICON_SIZE} />;
    case "nudge-pad": return <MousePointer2 size={14} />;
    case "copy": return <Copy size={ICON_SIZE} />;
    case "cut": return <Scissors size={ICON_SIZE} />;
    case "paste": return <ClipboardPaste size={ICON_SIZE} />;
    case "duplicate": return <CopyPlus size={ICON_SIZE} />;
    case "params": return <SlidersHorizontal size={ICON_SIZE} />;
    case "tower": return <Building2 size={ICON_SIZE} />;
    case "save": return <Save size={ICON_SIZE} />;
    case "menu": return <Menu size={ICON_SIZE} />;
    case "inspector": return <PanelRightOpen size={ICON_SIZE} />;
    // Shift and Ctrl read better as their own text than as any glyph.
    default: return null;
  }
}
