// 中文：方向键移动步长，以及与相机朝向相关的移动向量。
import type { ShortcutCommandId } from "../state/shortcutStore";
import type { Cell, Vec3Like } from "./cells";

const MIN_HORIZONTAL_HEADING_SQ = 1e-6;

/** Direction-key movement is authored in hundredths of one grid cell. */
export const DEFAULT_MOVE_STEP = 1;
export const MIN_MOVE_STEP = 0.01;
/** No shipped map is wider than 256 cells, so a larger single step has no effect. */
export const MAX_MOVE_STEP = 256;

// 中文：归一化持久化或输入的移动步长。
/** Clamp persisted or typed movement steps and keep exactly two meaningful decimals. */
export function normalizeMoveStep(value: unknown): number {
  const parsed = typeof value === "number" ? value
    : typeof value === "string" && value.trim().length > 0 ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) return DEFAULT_MOVE_STEP;
  const clamped = Math.min(MAX_MOVE_STEP, Math.max(MIN_MOVE_STEP, parsed));
  return Math.round((clamped + Number.EPSILON) * 100) / 100;
}

// 中文：生成两位小数的稳定显示值。
/** Stable two-decimal copy for the transformer's compact number field. */
export function moveStepLabel(value: unknown): string {
  return normalizeMoveStep(value).toFixed(2);
}

// 中文：紧凑单元选区只能按整格步长移动。
/**
 * The step a selection can actually persist.
 *
 * Compact mode-1 records store cells, not centimetre locations. A mixed
 * selection therefore shares their nearest whole-cell step so it remains
 * rigid; all-free mode-2/3 selections keep the configured hundredths.
 */
export function effectiveMoveStep(value: unknown, compactSelection: boolean): number {
  const normalized = normalizeMoveStep(value);
  return compactSelection ? Math.round(normalized) : normalized;
}

// 中文：按步长缩放网格方向，并保持两位小数。
/**
 * Scale a cardinal grid direction by the configured hundredth-cell step.
 *
 * One hundredth of a cell is one centimetre. Quantizing through that integer
 * first keeps the public delta to two decimals; `translateTransform` performs
 * the final centimetre snap after crossing into the file's units.
 */
export function scaledMoveDelta(delta: Cell, step: unknown, compactSelection = false): Cell {
  const centimetres = Math.round(effectiveMoveStep(step, compactSelection) * 100);
  return delta.map((axis) => axis * centimetres / 100) as Cell;
}

// 中文：六个移动命令在默认相机坐标系下的方向。
/**
 * The default camera-frame basis of the editor's six movement commands.
 *
 * Kept outside the app and viewport so a live pointer preview and an already
 * committed selection cannot drift into two different ideas of "left". The
 * first four are rotated into the current camera frame below; the final pair
 * remain the third-axis Page Up / Page Down commands.
 */
export const MOVE_COMMANDS: readonly [ShortcutCommandId, readonly [...Cell]][] = [
  ["editor-move-left", [1, 0, 0]],
  ["editor-move-right", [-1, 0, 0]],
  ["editor-move-forward", [0, 1, 0]],
  ["editor-move-backward", [0, -1, 0]],
  ["editor-move-up", [0, 0, 1]],
  ["editor-move-down", [0, 0, -1]],
];

/** Commands that offset a live drag without taking over its third-axis lift. */
export const LIVE_NUDGE_COMMANDS = MOVE_COMMANDS.slice(0, 4);

/**
 * Turn the camera's horizontal look direction into the nearest grid direction.
 *
 * Scene X/Z both run opposite cell X/Y. A grid nudge must still be exactly one
 * cell, so the stronger projected component wins; ties deliberately keep the
 * original default-view forward direction. A vertical or invalid view can be
 * restored from disk, and has no useful horizontal heading, so it gets that
 * same stable fallback.
 */
function cameraForwardCell(forward: Vec3Like): Cell {
  if (!Number.isFinite(forward.x) || !Number.isFinite(forward.z)) return [0, 1, 0];
  const x = -forward.x;
  const y = -forward.z;
  if (x * x + y * y < MIN_HORIZONTAL_HEADING_SQ) return [0, 1, 0];
  if (Math.abs(x) > Math.abs(y)) return [x < 0 ? -1 : 1, 0, 0];
  return [0, y < 0 ? -1 : 1, 0];
}

// 中文：把默认方向旋转到当前相机朝向。
/** Rotate a default-view movement delta into the camera's current grid heading. */
export function cameraRelativeMoveDelta(delta: Cell, cameraForward: Vec3Like): Cell {
  if (delta[2] !== 0) return [...delta];
  const forward = cameraForwardCell(cameraForward);
  // The default basis is left (+cell X) and forward (+cell Y). Once forward
  // turns, left is its counter-clockwise grid perpendicular.
  const x = delta[0] * forward[1] + delta[1] * forward[0];
  const y = -delta[0] * forward[0] + delta[1] * forward[1];
  return [
    x || 0,
    y || 0,
    0,
  ];
}

// 中文：匹配第一个命中的移动命令。
/** Resolve the first matching movement command in the current camera frame. */
export function matchedMoveDelta(
  matches: (command: ShortcutCommandId) => boolean,
  commands: readonly [ShortcutCommandId, readonly [...Cell]][] = MOVE_COMMANDS,
  cameraForward?: Vec3Like,
): Cell | null {
  const delta = commands.find(([command]) => matches(command))?.[1];
  if (!delta) return null;
  const resolved = [...delta] as Cell;
  return cameraForward ? cameraRelativeMoveDelta(resolved, cameraForward) : resolved;
}
