// 中文：原色选择弹出框：版式仿照浏览器原生取色器（饱和度/明度方块、吸管、色相条、RGB/HSL/HEX 数值）。
// 弹框只负责选一个 sRGB 颜色；它代表什么（染料还是染色后的样子）由调用方决定。
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ChevronsUpDown, Pipette } from "lucide-react";
import { hexOfHsl, hexOfHsv, hslOfHex, hsvOfHex, bytesOfHex, type Hsv } from "./hex";

type FieldFormat = "rgb" | "hsl" | "hex";
const FORMATS: readonly FieldFormat[] = ["rgb", "hsl", "hex"];

interface EyeDropperResult { sRGBHex: string }
interface EyeDropperLike { open(): Promise<EyeDropperResult> }
type EyeDropperConstructor = new () => EyeDropperLike;

/** The browser's EyeDropper, where there is one (Chromium 95+). */
function eyeDropperConstructor(): EyeDropperConstructor | null {
  const candidate = (window as typeof window & { EyeDropper?: EyeDropperConstructor }).EyeDropper;
  return typeof candidate === "function" ? candidate : null;
}

/** `#rrggbb` from what an eyedropper hands back, which may also be `rgb(...)`. */
function hexOfPicked(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(text)) return text;
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(text);
  if (!rgb) return null;
  return `#${[rgb[1], rgb[2], rgb[3]].map((part) => Math.max(0, Math.min(255, Number(part))).toString(16).padStart(2, "0")).join("")}`;
}

function draftsOf(hex: string, format: FieldFormat): string[] {
  if (format === "hex") return [hex];
  if (format === "rgb") return bytesOfHex(hex).map(String);
  const { h, s, l } = hslOfHex(hex);
  return [String(Math.round(h)), String(Math.round(s * 100)), String(Math.round(l * 100))];
}

/** The hex the fields describe, or null while any of them is not a number in range. */
function hexOfDrafts(drafts: readonly string[], format: FieldFormat): string | null {
  if (format === "hex") {
    const text = drafts[0].trim().toLowerCase();
    return /^#?[0-9a-f]{6}$/.test(text) ? (text.startsWith("#") ? text : `#${text}`) : null;
  }
  const values = drafts.map((draft) => draft.trim() === "" ? NaN : Number(draft));
  const limits = format === "rgb" ? [255, 255, 255] : [360, 100, 100];
  if (values.some((value, index) => !Number.isFinite(value) || value < 0 || value > limits[index])) return null;
  if (format === "rgb") return `#${values.map((value) => Math.round(value).toString(16).padStart(2, "0")).join("")}`;
  return hexOfHsl(values[0], values[1] / 100, values[2] / 100);
}

/** Whether one field holds a value its format accepts. */
function fieldValid(format: FieldFormat, index: number, draft: string): boolean {
  if (format === "hex") return /^#?[0-9a-f]{6}$/i.test(draft.trim());
  const value = draft.trim() === "" ? NaN : Number(draft);
  const limit = format === "rgb" ? 255 : index === 0 ? 360 : 100;
  return Number.isFinite(value) && value >= 0 && value <= limit;
}

const FIELD_LABELS: Record<FieldFormat, readonly string[]> = {
  rgb: ["R", "G", "B"],
  hsl: ["H", "S", "L"],
  hex: ["HEX"],
};

/**
 * A colour picker laid out like the browser's own.
 *
 * Saturation and value on the square, hue on the bar, an eyedropper beside the
 * swatch and the numbers underneath with the same RGB → HSL → HEX cycle, so the
 * 原色选择 picker reads the way the plain one next to it already does. The
 * square is drawn with CSS: white-to-hue across, clear-to-black down, which is
 * exactly HSV over sRGB, so the colour under the marker is the one reported.
 *
 * Drags and slider moves only preview; the value is committed once, on
 * release, because a selection's paint is an edit and each commit would be its
 * own undo step. A field, an arrow key or the eyedropper commits at once.
 */
export function DyeColorPicker({
  anchor,
  hex,
  label,
  resultColor,
  onPreview,
  onCommit,
  onCancel,
  onClose,
  children,
}: {
  /** The button the popover hangs from. */
  anchor: HTMLElement | null;
  /** The colour picked, as sRGB hex. */
  hex: string;
  label: string;
  /** What the swatch and marker are filled with when it differs from the pick, e.g. the colour a block can actually reach. */
  resultColor?: string;
  onPreview(hex: string): void;
  onCommit(hex: string): void;
  onCancel(): void;
  onClose(): void;
  /** Notes under the fields. */
  children?: ReactNode;
}) {
  const popoverRef = useRef<HTMLDivElement>(null);
  const squareRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{ left: number; top: number } | null>(null);
  const [hsv, setHsvState] = useState<Hsv>(() => hsvOfHex(hex));
  // Mirrored so pointer moves that arrive before a re-render build on the
  // latest value rather than on the one their closure captured.
  const hsvRef = useRef(hsv);
  const setHsv = (next: Hsv | ((current: Hsv) => Hsv)): void => {
    const resolved = typeof next === "function" ? next(hsvRef.current) : next;
    hsvRef.current = resolved;
    setHsvState(resolved);
  };
  const dragging = useRef(false);
  const pending = useRef<string | null>(null);
  const [format, setFormat] = useState<FieldFormat>("rgb");
  const [drafts, setDrafts] = useState(() => draftsOf(hex, "rgb"));
  const [picking, setPicking] = useState(false);
  const EyeDropper = eyeDropperConstructor();

  // Follow colours that arrive from elsewhere (the plain picker, the RGB
  // fields, undo), but not our own echo: re-deriving would lose a grey's hue.
  // 中文：外部改色时同步；自身预览回传的颜色不重算，以免灰色丢失色相。
  useEffect(() => {
    setHsv((current) => hexOfHsv(current) === hex.toLowerCase() ? current : hsvOfHex(hex, current));
  }, [hex]);
  useEffect(() => { setDrafts(draftsOf(hex, format)); }, [hex, format]);

  // Hung under its button and kept on screen, flipping above when the panel
  // leaves no room below; re-placed as the panel scrolls or the window resizes.
  // 中文：挂在按钮下方并保持在窗口内，下方空间不足时翻到上方。
  useLayoutEffect(() => {
    const place = (): void => {
      const popover = popoverRef.current;
      if (!popover || !anchor) return;
      const button = anchor.getBoundingClientRect();
      const { width, height } = popover.getBoundingClientRect();
      const left = Math.max(8, Math.min(button.right - width, window.innerWidth - width - 8));
      const below = button.bottom + 6;
      const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, button.top - height - 6);
      setPlacement((previous) => previous?.left === left && previous.top === top ? previous : { left, top });
    };
    place();
    popoverRef.current?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchor]);

  // A press anywhere else puts it away, like the browser's own popup.
  // 中文：点击弹框与按钮之外的地方即收起。
  useEffect(() => {
    const onPointerDown = (event: globalThis.PointerEvent): void => {
      const target = event.target as Node;
      if (popoverRef.current?.contains(target) || anchor?.contains(target)) return;
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [anchor, onClose]);

  const preview = (next: Hsv): void => {
    setHsv(next);
    const value = hexOfHsv(next);
    pending.current = value;
    onPreview(value);
  };
  const commit = (): void => {
    const value = pending.current;
    pending.current = null;
    if (value !== null) onCommit(value);
  };
  const commitHex = (value: string): void => {
    preview(hsvOfHex(value, hsvRef.current));
    commit();
  };

  const pickOnSquare = (event: PointerEvent<HTMLDivElement>): void => {
    const bounds = squareRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
    const s = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    const v = Math.max(0, Math.min(1, 1 - (event.clientY - bounds.top) / bounds.height));
    preview({ ...hsvRef.current, s, v });
  };
  const onSquareKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 0.1 : 0.02;
    const current = hsvRef.current;
    let next: Hsv | null = null;
    if (event.key === "ArrowLeft") next = { ...current, s: Math.max(0, current.s - step) };
    if (event.key === "ArrowRight") next = { ...current, s: Math.min(1, current.s + step) };
    if (event.key === "ArrowUp") next = { ...current, v: Math.min(1, current.v + step) };
    if (event.key === "ArrowDown") next = { ...current, v: Math.max(0, current.v - step) };
    if (!next) return;
    event.preventDefault();
    preview(next);
    commit();
  };

  const pickFromScreen = async (): Promise<void> => {
    if (!EyeDropper || picking) return;
    setPicking(true);
    try {
      const picked = hexOfPicked((await new EyeDropper().open()).sRGBHex);
      if (picked) commitHex(picked);
    } catch {
      // Esc in the eyedropper rejects; nothing was picked.
    } finally {
      setPicking(false);
      popoverRef.current?.focus({ preventScroll: true });
    }
  };

  const commitDrafts = (): void => {
    const value = hexOfDrafts(drafts, format);
    if (value === null) setDrafts(draftsOf(hex, format));
    else if (value !== hex.toLowerCase()) commitHex(value);
  };

  const hue = hexOfHsv({ h: hsv.h, s: 1, v: 1 });
  const shown = resultColor ?? hexOfHsv(hsv);
  const saturation = Math.round(hsv.s * 100);
  const value = Math.round(hsv.v * 100);
  return <div
    ref={popoverRef}
    className="dye-picker"
    role="dialog"
    aria-label={label}
    data-color-popover="true"
    tabIndex={-1}
    style={placement ? { left: placement.left, top: placement.top } : { visibility: "hidden" }}
    onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (dragging.current) {
        dragging.current = false;
        pending.current = null;
        onCancel();
        return;
      }
      onClose();
      anchor?.focus({ preventScroll: true });
    }}
  >
    <div className="dye-picker-head">
      <strong>{label}</strong>
    </div>
    <div
      ref={squareRef}
      className="dye-picker-square"
      role="slider"
      tabIndex={0}
      aria-label="饱和度与明度"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      aria-valuetext={`饱和度 ${saturation}%，明度 ${value}%`}
      title="拖动选择饱和度（左右）与明度（上下）；方向键微调"
      style={{ backgroundColor: hue }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture?.(event.pointerId);
        dragging.current = true;
        pickOnSquare(event);
      }}
      onPointerMove={(event) => { if (dragging.current) pickOnSquare(event); }}
      onPointerUp={() => {
        if (!dragging.current) return;
        dragging.current = false;
        commit();
      }}
      onPointerCancel={() => {
        if (!dragging.current) return;
        dragging.current = false;
        pending.current = null;
        onCancel();
      }}
      onKeyDown={onSquareKey}
    >
      <span
        className="dye-picker-square-marker"
        style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: shown }}
        aria-hidden="true"
      />
    </div>
    <div className="dye-picker-controls">
      <button
        type="button"
        className={`dye-picker-eyedropper${picking ? " is-active" : ""}`}
        aria-label="吸管"
        aria-pressed={picking}
        disabled={!EyeDropper}
        title={EyeDropper
          ? "吸管：从屏幕任意位置取色（包括场景视口），Esc 取消"
          : "当前浏览器不支持吸管（需要 Chrome / Edge 95 以上）"}
        onClick={() => { void pickFromScreen(); }}
      ><Pipette size={15} aria-hidden="true" /></button>
      <span className="dye-picker-swatch" style={{ background: shown }} title={`染色后的样子 ${shown}`} aria-hidden="true" />
      <input
        type="range"
        className="dye-picker-hue"
        min={0}
        max={359}
        step={1}
        value={Math.round(hsv.h) % 360}
        aria-label="色相"
        onChange={(event) => preview({ ...hsvRef.current, h: Number(event.target.value) })}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
    </div>
    <div className="dye-picker-fields">
      {FIELD_LABELS[format].map((field, index) => <label key={`${format}-${field}`} className="dye-picker-field">
        <input
          className="setting-number"
          type="text"
          inputMode={format === "hex" ? "text" : "numeric"}
          spellCheck={false}
          aria-label={field}
          aria-invalid={!fieldValid(format, index, drafts[index] ?? "")}
          value={drafts[index] ?? ""}
          onChange={(event) => {
            const next = [...drafts];
            next[index] = event.target.value;
            setDrafts(next);
          }}
          onBlur={commitDrafts}
          onKeyDown={(event) => {
            if (event.key === "Enter") { event.preventDefault(); commitDrafts(); }
          }}
        />
        <span>{field}</span>
      </label>)}
      <button
        type="button"
        className="dye-picker-format"
        aria-label="切换数值格式"
        title={`切换为 ${FORMATS[(FORMATS.indexOf(format) + 1) % FORMATS.length].toUpperCase()}`}
        onClick={() => setFormat(FORMATS[(FORMATS.indexOf(format) + 1) % FORMATS.length])}
      ><ChevronsUpDown size={14} aria-hidden="true" /></button>
    </div>
    {children ? <div className="dye-picker-notes">{children}</div> : null}
  </div>;
}
