// 中文：虚拟按键的可用性判定——隐藏/禁用/可用，与键盘快捷键的门槛保持一致。
import { EDIT_GESTURE_BLOCKED_COMMANDS } from "../../editor/history";
import type { ShortcutCommandId } from "../../state/shortcutStore";
import {
  NUDGE_PAD_COMMANDS,
  TOOL_PICKER_COMMANDS,
  VIRTUAL_CONTROLS,
  virtualControl,
} from "./virtualControlCatalog";
import type {
  VirtualAvailability,
  VirtualControlId,
  VirtualControlsContext,
} from "./virtualControlTypes";

/**
 * Three states, not two.
 *
 * `hidden` means the control is meaningless right now and would only cost
 * screen: a viewer has no undo, a non-推塔 map has no module panel. `disabled`
 * means it is the right control at the wrong moment, and keeping it on screen
 * greyed out is what stops the layout from reflowing under a finger that is
 * already reaching for it.
 */

const BLOCKED = new Set<ShortcutCommandId>(EDIT_GESTURE_BLOCKED_COMMANDS);

/** The commands one control can dispatch, including the compound pads. */
function commandsOf(id: VirtualControlId): readonly ShortcutCommandId[] {
  if (id === "tool-picker") return TOOL_PICKER_COMMANDS.map((entry) => entry.command);
  if (id === "nudge-pad") return NUDGE_PAD_COMMANDS.map((entry) => entry.command);
  const { command } = virtualControl(id);
  return command ? [command] : [];
}

/**
 * Edit controls that must go grey while a pointer gesture is live, because
 * `App` refuses their command until the gesture commits.
 *
 * The nudge pad is the deliberate exception: the controller folds its
 * directions into the live preview (lifting a region corner is the one thing a
 * phone cannot do with a second finger). 取消 is not exempt here -- App drops
 * `editor-cancel` during a press-drag like every other blocked command -- and
 * is let through by `virtualControlAvailability` only while a region corner is
 * waiting, the one case App answers it ahead of the gesture gate.
 */
// 中文：手势进行中需禁用的编辑控件；微调盘是有意的例外，取消仅在等待第二角时可用。
const GESTURE_EXEMPT: ReadonlySet<VirtualControlId> = new Set<VirtualControlId>(["nudge-pad"]);

/** Edit controls whose commands include one `matches` in `blocked`. */
function editControlsDispatching(blocked: (command: ShortcutCommandId) => boolean): ReadonlySet<VirtualControlId> {
  return new Set(
    VIRTUAL_CONTROLS
      .filter((definition) => definition.group === "edit")
      // A toggle only flips a latch the next press reads, so it never races
      // the model; it has no command either, which is why this test covers both.
      .filter((definition) => commandsOf(definition.id).some(blocked))
      .map((definition) => definition.id),
  );
}

const GESTURE_BLOCKED_CONTROLS: ReadonlySet<VirtualControlId> = new Set(
  [...editControlsDispatching((command) => BLOCKED.has(command))].filter((id) => !GESTURE_EXEMPT.has(id)),
);

/**
 * Edit controls App refuses while an edit job owns the model: every
 * gesture-blocked command except 应用, which queues behind the running job.
 * Latches, 菜单 and 详情 run no blocked command and stay usable.
 */
// 中文：分批编辑任务运行时禁用的控件——与键盘门槛一致，应用除外。
const JOB_BLOCKED_CONTROLS: ReadonlySet<VirtualControlId> = editControlsDispatching(
  (command) => BLOCKED.has(command) && command !== "region-apply",
);

function editAvailability(id: VirtualControlId, ctx: VirtualControlsContext): VirtualAvailability {
  switch (id) {
    case "tool-picker":
      return "enabled";
    case "undo":
      return ctx.canUndo ? "enabled" : "disabled";
    case "redo":
      return ctx.canRedo ? "enabled" : "disabled";
    case "delete":
      return ctx.selectionCount > 0 || ctx.hasRegion ? "enabled" : "disabled";
    case "rotate-cw":
    case "rotate-ccw":
      // Rotation applies to a selection, a pending placement and a paste alike,
      // and the editor itself decides which; the button never has to.
      return "enabled";
    case "cancel":
      return "enabled";
    case "region-mode":
      return ctx.regionAvailable ? "enabled" : "disabled";
    case "region-apply":
      return ctx.hasRegion ? "enabled" : "hidden";
    case "shift":
    case "ctrl":
    case "drill":
      return "enabled";
    case "nudge-pad":
      return ctx.selectionCount > 0 || ctx.hasRegion || ctx.dragActive ? "enabled" : "hidden";
    case "copy":
      return ctx.selectionCount > 0 || ctx.hasRegion ? "enabled" : "disabled";
    case "cut":
    case "duplicate":
    case "params":
      return ctx.selectionCount > 0 ? "enabled" : "disabled";
    case "paste":
      return ctx.canPaste ? "enabled" : "disabled";
    case "tower":
      return ctx.towerAvailable ? "enabled" : "hidden";
    case "save":
      return "enabled";
    case "menu":
      return ctx.menuAvailable ? "enabled" : "hidden";
    case "inspector":
      return ctx.selectionPanelAvailable ? "enabled" : "hidden";
    default:
      return "hidden";
  }
}

function baseAvailability(id: VirtualControlId, ctx: VirtualControlsContext): VirtualAvailability {
  if (virtualControl(id).group === "camera") {
    // 聚焦 is the viewer's: `viewer-focus` acts only on a viewer pick, which
    // entering edit mode retires, so an editor selection does not enable it.
    if (id === "focus") return ctx.canFocus ? "enabled" : "disabled";
    return "enabled";
  }
  if (!ctx.hasScene) return "hidden";
  // 编辑 is the door into edit mode, so it is the one edit control that shows
  // while the session is only viewing.
  if (id === "edit-toggle") return ctx.canToggleEditing ? "enabled" : "hidden";
  if (!ctx.editing) return "hidden";
  // A read-only session: the controls stay put and grey, so the layout the
  // user has learnt does not collapse. An edit job is narrower and is applied
  // after this, in `virtualControlAvailability`.
  if (!ctx.editable) return "disabled";
  return editAvailability(id, ctx);
}

/**
 * Whether one control is hidden, disabled or usable right now.
 *
 * Every rule here mirrors a gate the keyboard path already has, so a virtual
 * button can never reach a command a key could not: the overlay is a second
 * way to the same commands, not a second set of rules.
 */
// 中文：单个控件的当前可用性；规则与键盘路径的门槛一一对应。
export function virtualControlAvailability(
  id: VirtualControlId,
  ctx: VirtualControlsContext,
): VirtualAvailability {
  const base = baseAvailability(id, ctx);
  if (base !== "enabled") return base;
  // App answers 取消 for a waiting corner ahead of both gates below.
  if (id === "cancel" && ctx.awaitingRegionPoint) return base;
  if (ctx.dragActive && GESTURE_BLOCKED_CONTROLS.has(id)) return "disabled";
  if (ctx.editJobActive && JOB_BLOCKED_CONTROLS.has(id)) return "disabled";
  return base;
}
