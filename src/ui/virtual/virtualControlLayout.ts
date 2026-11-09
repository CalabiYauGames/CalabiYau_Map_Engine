// 中文：虚拟按键的布局几何——默认位置、尺寸、锚点与像素框换算、镜像与数据净化。
import {
  VIRTUAL_EDGE_MARGIN,
  VIRTUAL_OPACITY_RANGE,
  VIRTUAL_SCALE_RANGE,
  type PlacedRect,
  type StageSize,
  type VirtualAnchor,
  type VirtualControlId,
  type VirtualControlPlacement,
  type VirtualLayoutOrientation,
} from "./virtualControlTypes";
import { virtualControl } from "./virtualControlCatalog";

/**
 * The default touch minimum. Compact portrait stages use a 36px floor.
 *
 * Both dimensions are floored at it rather than the area: a 112x44 speed
 * rocker is comfortable because it is wide, and shrinking its height below a
 * finger's width would make the two halves indistinguishable. The stylesheet
 * enforces the same minimum on the rendered button, so the number lives here
 * only to keep hit tests and the layout editor's drag box in agreement.
 */
const MIN_TOUCH_TARGET = 44;

/** How far x/y may sit from an anchor before a placement is nonsense rather than off-screen. */
const MAX_OFFSET = 4000;

const DEFAULT_GRID_STEP = 4;

const ANCHORS: readonly VirtualAnchor[] = ["top-left", "top-right", "bottom-left", "bottom-right"];

/**
 * Which layout a stage uses.
 *
 * A square stage counts as landscape: the landscape layout keeps both thumb
 * controls on the bottom edge, which a square viewport has room for.
 */
// 中文：宽 >= 高 视为横屏。
export function orientationOf(stage: StageSize): VirtualLayoutOrientation {
  return stage.width >= stage.height ? "landscape" : "portrait";
}

/** Keep the portrait columns and thumb controls separated on small phones. */
export function virtualLayoutScale(stage: StageSize): number {
  if (stage.width <= 0 || stage.height <= 0 || orientationOf(stage) === "landscape") return 1;
  return Math.min(1, stage.width / 360, stage.height / 540);
}

type Offsets = { anchor: VirtualAnchor; x: number; y: number };

/**
 * Landscape: a phone held sideways, as shallow as 780x300 once the browser
 * chrome and the editor's own docks are gone.
 *
 * Both thumbs own a bottom corner (move stick left, look pad right), the fly
 * column stands immediately inboard of the look pad, the nudge pad takes the
 * bottom centre, and every command button lies in two rows along the top
 * corners. The top centre stays empty for the transform dock.
 */
// 中文：横屏——双拇指占底部两角，命令键沿顶部两角排两行，顶部中间留给变换面板。
const LANDSCAPE: Record<VirtualControlId, Offsets> = {
  // Camera
  "move-stick": { anchor: "bottom-left", x: 12, y: 12 },
  "look-pad": { anchor: "bottom-right", x: 12, y: 12 },
  "fly-down": { anchor: "bottom-right", x: 152, y: 12 },
  "fly-up": { anchor: "bottom-right", x: 152, y: 68 },
  boost: { anchor: "bottom-right", x: 152, y: 124 },
  speed: { anchor: "top-right", x: 64, y: 8 },
  more: { anchor: "top-right", x: 8, y: 8 },
  home: { anchor: "bottom-left", x: 152, y: 124 },
  focus: { anchor: "bottom-left", x: 208, y: 124 },
  // Editor — top-left row 1
  undo: { anchor: "top-left", x: 8, y: 8 },
  redo: { anchor: "top-left", x: 64, y: 8 },
  delete: { anchor: "top-left", x: 120, y: 8 },
  "rotate-cw": { anchor: "top-left", x: 176, y: 8 },
  // Editor — top-left row 2
  cancel: { anchor: "top-left", x: 8, y: 64 },
  "region-mode": { anchor: "top-left", x: 64, y: 64 },
  "region-apply": { anchor: "top-left", x: 120, y: 64 },
  // Stands in for the 选中内容 rail, which a phone floats over this corner.
  inspector: { anchor: "top-left", x: 176, y: 64 },
  // Editor — top-right row 2 (row 1 is 速度 and 更多)
  shift: { anchor: "top-right", x: 8, y: 64 },
  ctrl: { anchor: "top-right", x: 64, y: 64 },
  // Editor — the nudge pad sits inboard of the fly column, anchored to the
  // same edge so the gap between them holds at every stage width.
  "nudge-pad": { anchor: "bottom-right", x: 208, y: 12 },
  // Hidden by default: parked in the two free bands flanking the nudge pad, so
  // pinning one from the 更多 sheet lands it somewhere usable straight away.
  "edit-toggle": { anchor: "bottom-left", x: 152, y: 68 },
  "tool-picker": { anchor: "bottom-left", x: 208, y: 68 },
  "rotate-ccw": { anchor: "bottom-left", x: 152, y: 12 },
  drill: { anchor: "bottom-left", x: 208, y: 12 },
  menu: { anchor: "bottom-left", x: 264, y: 68 },
  save: { anchor: "bottom-left", x: 264, y: 124 },
  copy: { anchor: "bottom-right", x: 348, y: 124 },
  cut: { anchor: "bottom-right", x: 404, y: 124 },
  paste: { anchor: "bottom-right", x: 348, y: 68 },
  duplicate: { anchor: "bottom-right", x: 404, y: 68 },
  params: { anchor: "bottom-right", x: 348, y: 12 },
  tower: { anchor: "bottom-right", x: 404, y: 12 },
};

/**
 * Portrait: a phone held upright, as narrow as 360x560.
 *
 * The free top-centre band leaves barely 60px on each side of a 360px stage, so
 * the command buttons run down the left and right edges as columns instead of
 * rows, and 速度 drops to the second right-hand slot. The nudge pad sits
 * directly above the move stick, where the left thumb reaches it without
 * leaving the stick.
 */
// 中文：竖屏——命令键沿左右边缘排成列（顶部中间太窄），微调盘位于移动摇杆正上方。
const PORTRAIT: Record<VirtualControlId, Offsets> = {
  // Camera
  "move-stick": { anchor: "bottom-left", x: 12, y: 12 },
  "look-pad": { anchor: "bottom-right", x: 12, y: 12 },
  "fly-down": { anchor: "bottom-right", x: 152, y: 12 },
  "fly-up": { anchor: "bottom-right", x: 152, y: 68 },
  boost: { anchor: "bottom-right", x: 152, y: 124 },
  more: { anchor: "top-right", x: 8, y: 8 },
  speed: { anchor: "top-right", x: 8, y: 64 },
  // Editor — left column
  undo: { anchor: "top-left", x: 8, y: 8 },
  redo: { anchor: "top-left", x: 8, y: 64 },
  delete: { anchor: "top-left", x: 8, y: 120 },
  "rotate-cw": { anchor: "top-left", x: 8, y: 176 },
  // Editor — right column, below 速度
  cancel: { anchor: "top-right", x: 8, y: 120 },
  "region-mode": { anchor: "top-right", x: 8, y: 176 },
  "region-apply": { anchor: "top-right", x: 8, y: 232 },
  shift: { anchor: "top-right", x: 8, y: 288 },
  ctrl: { anchor: "top-right", x: 8, y: 344 },
  // Editor — nudge pad above the move stick (132 + an 8px gap).
  "nudge-pad": { anchor: "bottom-left", x: 12, y: 152 },
  // The second left column's first slot below the free top band: the left
  // column is full down to the nudge pad on a 560px stage.
  inspector: { anchor: "top-left", x: 64, y: 64 },
  // Hidden by default: four inner columns, clear of the thumb controls.
  "edit-toggle": { anchor: "top-left", x: 232, y: 344 },
  "tool-picker": { anchor: "top-left", x: 64, y: 120 },
  "rotate-ccw": { anchor: "top-left", x: 64, y: 176 },
  drill: { anchor: "top-left", x: 120, y: 64 },
  home: { anchor: "top-left", x: 120, y: 120 },
  focus: { anchor: "top-left", x: 120, y: 176 },
  copy: { anchor: "top-left", x: 176, y: 120 },
  cut: { anchor: "top-left", x: 176, y: 176 },
  paste: { anchor: "top-left", x: 176, y: 232 },
  duplicate: { anchor: "top-left", x: 176, y: 288 },
  params: { anchor: "top-left", x: 232, y: 120 },
  tower: { anchor: "top-left", x: 232, y: 176 },
  save: { anchor: "top-left", x: 232, y: 232 },
  menu: { anchor: "top-left", x: 232, y: 288 },
};

const DEFAULTS: Record<VirtualLayoutOrientation, Record<VirtualControlId, Offsets>> = {
  landscape: LANDSCAPE,
  portrait: PORTRAIT,
};

/**
 * Where a control sits before the user moves it.
 *
 * Hidden-by-default controls get a real position too: `hidden` is the only
 * thing that separates them, so pinning one from the 更多 sheet is a single
 * flag flip and never a blind drop at the origin.
 */
// 中文：默认位置；默认隐藏的控件同样有合理坐标，只是 hidden 为 true。
export function defaultPlacement(
  id: VirtualControlId,
  orientation: VirtualLayoutOrientation,
): VirtualControlPlacement {
  const offsets = DEFAULTS[orientation][id];
  return {
    anchor: offsets.anchor,
    x: offsets.x,
    y: offsets.y,
    scale: 1,
    opacity: 1,
    hidden: virtualControl(id).defaultHidden === true,
  };
}

/** The on-screen box at the per-control, global and responsive layout scales. */
// 中文：常规触控目标最小 44px，紧凑竖屏最小 36px。
export function controlSize(
  id: VirtualControlId,
  scale: number,
  globalScale: number,
  layoutScale = 1,
): { width: number; height: number } {
  const definition = virtualControl(id);
  const factor = scale * globalScale * layoutScale;
  const minimum = layoutScale < 1 ? 36 : MIN_TOUCH_TARGET;
  return {
    width: Math.max(minimum, Math.round(definition.width * factor)),
    height: Math.max(minimum, Math.round(definition.height * factor)),
  };
}

function clampIntoStage(value: number, size: number, extent: number): number {
  const limit = extent - VIRTUAL_EDGE_MARGIN - size;
  // A stage too small for the box plus both margins has no valid range at all;
  // pinning to the near margin keeps the control reachable instead of pushing
  // it off the far edge. Rotating a phone hits this on the fly column.
  if (limit <= VIRTUAL_EDGE_MARGIN) return VIRTUAL_EDGE_MARGIN;
  return Math.min(Math.max(value, VIRTUAL_EDGE_MARGIN), limit);
}

/**
 * Turn an anchored placement into the pixel box the overlay renders.
 *
 * The clamp is what makes a saved layout survive a rotation or a window
 * resize: a portrait offset applied to a landscape stage would otherwise put
 * the right-hand column past the bottom edge.
 */
// 中文：锚点偏移换算为像素框，并夹在舞台内（含边距）。
export function placedRect(
  placement: VirtualControlPlacement,
  size: { width: number; height: number },
  stage: StageSize,
  layoutScale = 1,
): PlacedRect {
  const fromLeft = placement.anchor === "top-left" || placement.anchor === "bottom-left";
  const fromTop = placement.anchor === "top-left" || placement.anchor === "top-right";
  const x = placement.x * layoutScale;
  const y = placement.y * layoutScale;
  const rawLeft = fromLeft ? x : stage.width - x - size.width;
  const rawTop = fromTop ? y : stage.height - y - size.height;
  return {
    left: clampIntoStage(rawLeft, size.width, stage.width),
    top: clampIntoStage(rawTop, size.height, stage.height),
    width: size.width,
    height: size.height,
  };
}

/**
 * The inverse of `placedRect`, as the layout editor needs it after a drag.
 *
 * The anchor is re-derived from the quadrant the box's centre landed in rather
 * than kept, so a control dragged across the screen measures its offset from
 * the corner it now lives near and keeps that distance when the stage resizes.
 * Ties go to the bottom and to the left, matching the move stick's home corner.
 */
// 中文：拖动后反推锚点与偏移；锚点取中心所在象限，平分时取下/左。
export function placementFromRect(
  rect: PlacedRect,
  stage: StageSize,
  keep: Pick<VirtualControlPlacement, "scale" | "opacity" | "hidden">,
  layoutScale = 1,
): VirtualControlPlacement {
  const centerX = rect.left + rect.width / 2;
  const centerY = rect.top + rect.height / 2;
  const fromLeft = centerX <= stage.width / 2;
  const fromTop = centerY < stage.height / 2;
  const anchor: VirtualAnchor = fromTop
    ? (fromLeft ? "top-left" : "top-right")
    : (fromLeft ? "bottom-left" : "bottom-right");
  const x = fromLeft ? rect.left : stage.width - rect.left - rect.width;
  const y = fromTop ? rect.top : stage.height - rect.top - rect.height;
  return {
    anchor,
    x: Math.max(0, Math.round(x / layoutScale)),
    y: Math.max(0, Math.round(y / layoutScale)),
    scale: keep.scale,
    opacity: keep.opacity,
    hidden: keep.hidden,
  };
}

/**
 * The strip along the top edge the app's viewport dock occupies beside the
 * overlay: 8px of margin plus one 44px touch row, plus a gap.
 */
export const DOCK_BAND_BOTTOM = 60;
/** Narrower than this and the band is no use to the dock; it falls back to the full width. */
const MIN_DOCK_BAND = 120;

/**
 * How far the dock must stay from each side so it covers no visible control.
 *
 * Measured from the boxes actually on screen rather than from the shipped
 * defaults, so a moved, enlarged or re-scaled control is respected too. A
 * control counts toward the side its centre is on. When the controls leave too
 * little room between them the full width comes back: a dock that scrolls over
 * a button is still usable, one squeezed to nothing is not.
 */
// 中文：顶部条带中给视口浮动面板留出的左右内缩，按实际可见控件计算。
export function dockBandInsets(rects: readonly PlacedRect[], stage: StageSize): { left: number; right: number } {
  let left = VIRTUAL_EDGE_MARGIN;
  let right = VIRTUAL_EDGE_MARGIN;
  for (const rect of rects) {
    if (rect.top >= DOCK_BAND_BOTTOM) continue;
    if (rect.left + rect.width / 2 < stage.width / 2) {
      left = Math.max(left, rect.left + rect.width + VIRTUAL_EDGE_MARGIN);
    } else {
      right = Math.max(right, stage.width - rect.left + VIRTUAL_EDGE_MARGIN);
    }
  }
  if (stage.width - left - right < MIN_DOCK_BAND) return { left: VIRTUAL_EDGE_MARGIN, right: VIRTUAL_EDGE_MARGIN };
  return { left, right };
}

const MIRRORED: Record<VirtualAnchor, VirtualAnchor> = {
  "top-left": "top-right",
  "top-right": "top-left",
  "bottom-left": "bottom-right",
  "bottom-right": "bottom-left",
};

/**
 * Flip a placement to the other side of the stage.
 *
 * Only the anchor changes: x/y are edge distances, so a left-handed layout is
 * the right-handed one measured from the opposite corner.
 */
// 中文：左右镜像——只换锚点，偏移量不变（左手玩家）。
export function mirrorPlacement(placement: VirtualControlPlacement): VirtualControlPlacement {
  return { ...placement, anchor: MIRRORED[placement.anchor] };
}

/** Quantise a dragged offset, so hand-placed controls still line up. */
// 中文：拖动吸附到 4px 网格。
export function snapToGrid(value: number, step: number = DEFAULT_GRID_STEP): number {
  if (!Number.isFinite(value)) return 0;
  const size = Number.isFinite(step) && step > 0 ? step : DEFAULT_GRID_STEP;
  return Math.round(value / size) * size;
}

/** A finite number clamped into `range`; anything else is `fallback`. Shared with the store's sanitizer. */
export function clampRange(value: unknown, range: { min: number; max: number }, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, range.min), range.max);
}

function clampOffset(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(value, 0), MAX_OFFSET);
}

/**
 * Read one placement out of untrusted storage, field by field.
 *
 * A layout is the one piece of virtual-control state a user can lose work in,
 * so a single bad field falls back on its own rather than discarding the whole
 * placement — a NaN scale should not also forget where the control was.
 */
// 中文：逐字段净化持久化的位置数据，坏字段单独回退。
export function sanitizePlacement(
  value: unknown,
  fallback: VirtualControlPlacement,
): VirtualControlPlacement {
  if (typeof value !== "object" || value === null) return { ...fallback };
  const raw = value as Partial<Record<keyof VirtualControlPlacement, unknown>>;
  const anchor = ANCHORS.includes(raw.anchor as VirtualAnchor)
    ? (raw.anchor as VirtualAnchor)
    : fallback.anchor;
  return {
    anchor,
    x: clampOffset(raw.x, fallback.x),
    y: clampOffset(raw.y, fallback.y),
    scale: clampRange(raw.scale, VIRTUAL_SCALE_RANGE, fallback.scale),
    opacity: clampRange(raw.opacity, VIRTUAL_OPACITY_RANGE, fallback.opacity),
    hidden: typeof raw.hidden === "boolean" ? raw.hidden : fallback.hidden,
  };
}
