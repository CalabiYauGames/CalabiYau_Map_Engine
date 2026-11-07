// 中文：虚拟按键目录——每个控件的类型、文案、对应命令与基准尺寸（单一事实来源）。
import type { VirtualControlDefinition, VirtualControlId } from "./virtualControlTypes";

const BUTTON = 48;
const STICK = 132;

/**
 * The single source of truth for what each virtual control is.
 *
 * Order matters twice: it is the render order (later controls paint above
 * earlier ones), and it is the order the 更多 sheet lists commands in.
 */
export const VIRTUAL_CONTROLS: readonly VirtualControlDefinition[] = [
  // Camera
  { id: "move-stick", kind: "stick", group: "camera", label: "移动", description: "移动摇杆：推动以前后左右飞行，推得越远越快", width: STICK, height: STICK },
  { id: "look-pad", kind: "pad", group: "camera", label: "视角", description: "视角触控板：拖动以转动和俯仰视角", width: STICK, height: STICK },
  { id: "fly-up", kind: "hold", group: "camera", label: "上升", description: "按住以垂直上升", vertical: 1, width: BUTTON, height: BUTTON },
  { id: "fly-down", kind: "hold", group: "camera", label: "下降", description: "按住以垂直下降", vertical: -1, width: BUTTON, height: BUTTON },
  { id: "boost", kind: "toggle", group: "camera", label: "加速", description: "切换加速飞行", latch: "boost", width: BUTTON, height: BUTTON },
  { id: "speed", kind: "speed", group: "camera", label: "速度", description: "降低或提高飞行速度", repeat: true, width: 112, height: 44 },
  { id: "home", kind: "tap", group: "camera", label: "复位", description: "回到初始视角", command: "home", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "focus", kind: "tap", group: "camera", label: "聚焦", description: "聚焦到选中的 Actor", command: "viewer-focus", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "more", kind: "more", group: "camera", label: "更多", description: "全部操作与按键布局", width: BUTTON, height: BUTTON },
  // Editor
  { id: "edit-toggle", kind: "tap", group: "edit", label: "编辑", description: "进入或退出编辑模式", command: "edit-mode", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "tool-picker", kind: "tools", group: "edit", label: "工具", description: "切换编辑工具", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "undo", kind: "tap", group: "edit", label: "撤销", description: "撤销上一步", command: "editor-undo", repeat: true, width: BUTTON, height: BUTTON },
  { id: "redo", kind: "tap", group: "edit", label: "重做", description: "重做下一步", command: "editor-redo", repeat: true, width: BUTTON, height: BUTTON },
  { id: "delete", kind: "tap", group: "edit", label: "删除", description: "删除选中物件或区域内容", command: "editor-delete", width: BUTTON, height: BUTTON },
  { id: "rotate-cw", kind: "tap", group: "edit", label: "旋转", description: "顺时针旋转 90°", command: "editor-rotate-clockwise", width: BUTTON, height: BUTTON },
  { id: "rotate-ccw", kind: "tap", group: "edit", label: "反转", description: "逆时针旋转 90°", command: "editor-rotate-counterclockwise", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "cancel", kind: "tap", group: "edit", label: "取消", description: "取消放置、粘贴、区域或选择", command: "editor-cancel", width: BUTTON, height: BUTTON },
  { id: "region-mode", kind: "toggle", group: "edit", label: "区域", description: "区域框选模式：拖动框选，或轻触两次定出两角", latch: "regionMode", width: BUTTON, height: BUTTON },
  { id: "region-apply", kind: "tap", group: "edit", label: "应用", description: "对区域执行当前工具", command: "region-apply", width: BUTTON, height: BUTTON },
  { id: "shift", kind: "toggle", group: "edit", label: "Shift", description: "锁定 Shift：加选、连续放置", latch: "shift", width: BUTTON, height: BUTTON },
  { id: "ctrl", kind: "toggle", group: "edit", label: "Ctrl", description: "锁定 Ctrl：切换选取、吸色、暂停吸附", latch: "ctrl", width: BUTTON, height: BUTTON },
  { id: "drill", kind: "toggle", group: "edit", label: "成员", description: "锁定钻取：选择对象内的单个成员", latch: "drill", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "nudge-pad", kind: "dpad", group: "edit", label: "微调", description: "逐格移动选择；拖动中抬高或平移框角", repeat: true, width: 108, height: 108 },
  { id: "copy", kind: "tap", group: "edit", label: "复制", description: "复制选择或区域", command: "editor-copy", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "cut", kind: "tap", group: "edit", label: "剪切", description: "剪切选择", command: "editor-cut", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "paste", kind: "tap", group: "edit", label: "粘贴", description: "开始粘贴剪贴板内容", command: "editor-paste", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "duplicate", kind: "tap", group: "edit", label: "副本", description: "原地复制一份选择", command: "editor-duplicate", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "params", kind: "tap", group: "edit", label: "属性", description: "打开选中物件的属性设置", command: "selection-parameters", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "tower", kind: "tap", group: "edit", label: "模块", description: "打开推塔射击模块设置", command: "tower-module-settings", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "save", kind: "tap", group: "edit", label: "保存", description: "保存当前编辑", command: "editor-save", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "menu", kind: "tap", group: "edit", label: "菜单", description: "打开编辑菜单", width: BUTTON, height: BUTTON, defaultHidden: true },
  { id: "inspector", kind: "tap", group: "edit", label: "详情", description: "展开或收起选中内容面板", width: BUTTON, height: BUTTON },
];

export const VIRTUAL_CONTROL_IDS: readonly VirtualControlId[] = VIRTUAL_CONTROLS.map((control) => control.id);

const BY_ID = new Map(VIRTUAL_CONTROLS.map((control) => [control.id, control]));

export function virtualControl(id: VirtualControlId): VirtualControlDefinition {
  const control = BY_ID.get(id);
  if (!control) throw new Error(`unknown virtual control ${id}`);
  return control;
}

export function isVirtualControlId(value: unknown): value is VirtualControlId {
  return typeof value === "string" && BY_ID.has(value as VirtualControlId);
}

/** The six `nudge-pad` directions, in the order the pad lays them out. */
export const NUDGE_PAD_COMMANDS = [
  { command: "editor-move-forward", label: "前", description: "向前一格" },
  { command: "editor-move-left", label: "左", description: "向左一格" },
  { command: "editor-move-right", label: "右", description: "向右一格" },
  { command: "editor-move-backward", label: "后", description: "向后一格" },
  { command: "editor-move-up", label: "升", description: "向上一层；拖动中抬高框角" },
  { command: "editor-move-down", label: "降", description: "向下一层；拖动中降低框角" },
] as const;

/** The six edit tools the `tool-picker` offers, as their keyboard commands. */
export const TOOL_PICKER_COMMANDS = [
  { command: "tool-select", tool: "select", label: "选择" },
  { command: "tool-place", tool: "place", label: "放置" },
  { command: "tool-transform", tool: "transform", label: "变换" },
  { command: "tool-paint", tool: "paint", label: "涂装" },
  { command: "tool-erase", tool: "erase", label: "删除" },
  { command: "tool-connect", tool: "connect", label: "连接" },
] as const;
