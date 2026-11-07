// 中文：快捷键参考与上下文提示的数据源：按编辑状态/当前工具挑选展示条目。
import type { EditDrag } from "../editor/drag";
import { EDIT_TOOLS, TRANSFORM_MODES, type EditTool } from "../state/editorStore";
import {
  DEFAULT_SHORTCUT_BINDINGS,
  shortcutLabels,
  shortcutMatches,
  type ShortcutBindings,
  type ShortcutCommandId,
} from "../state/shortcutStore";
import { isTextEntryTarget } from "./keyboardGuards";
import type { InputInterfaceMode } from "./inputInterface";

/** One command as it appears in both the F1 reference and compact hints. */
export interface ShortcutEntry {
  id: string;
  /** Alternatives are separate labels; a chord such as Ctrl+E stays together. */
  keys: readonly string[];
  action: string;
  note?: string;
  /** Present only when this row has a keyboard binding the user can replace. */
  command?: ShortcutCommandId;
}

export interface ShortcutSection {
  id: string;
  title: string;
  entries: readonly ShortcutEntry[];
}

function shortcut(id: string, keys: readonly string[], action: string, note?: string): ShortcutEntry {
  return { id, keys, action, ...(note ? { note } : {}) };
}

function commandShortcut(
  command: ShortcutCommandId,
  action: string,
  bindings: ShortcutBindings,
  note?: string,
  id = command,
): ShortcutEntry {
  return { id, command, keys: shortcutLabels(command, bindings), action, ...(note ? { note } : {}) };
}

function commandPointerShortcut(
  command: ShortcutCommandId,
  pointerKey: string,
  action: string,
  bindings: ShortcutBindings,
  note?: string,
  id = command,
): ShortcutEntry {
  return {
    id,
    command,
    keys: shortcutLabels(command, bindings).map((key) => `${key}+${pointerKey}`),
    action,
    ...(note ? { note } : {}),
  };
}

const pointer = (id: string, keys: readonly string[], action: string, note?: string) => shortcut(id, keys, action, note);

/** Touch-only reference. Keyboard commands stay available but are not advertised here. */
function touchShortcutSections(virtualControls: boolean): readonly ShortcutSection[] {
  // Only where the overlay is actually on screen: a hybrid laptop on 自动, or a
  // phone with 虚拟按键 关闭, must not be told about controls it cannot see.
  const virtual: readonly ShortcutSection[] = virtualControls ? [{
    id: "touch-virtual",
    title: "虚拟按键",
    entries: [
      pointer("virtual-move", ["移动摇杆"], "前后左右飞行，推得越远越快"),
      pointer("virtual-look", ["视角触控板"], "转动与俯仰视角；按住摇杆或触控板时单指拖动画面也可转动视角"),
      pointer("virtual-fly", ["上升 / 下降 / 加速"], "垂直飞行与加速"),
      pointer("virtual-speed", ["速度 − / +"], "临时调整飞行速度"),
      pointer("virtual-region", ["区域 + 单指拖动"], "框选区域；或轻触两次定出两角"),
      pointer("virtual-latch", ["修饰键锁定"], "相当于按住修饰键：加选、切换选取、吸色、暂停吸附"),
      pointer("virtual-nudge", ["微调"], "逐格移动选择；拖动区域时抬高或平移框角"),
      pointer("virtual-more", ["更多"], "全部操作，以及自定义按键位置、大小与透明度", "设置 → 相机与操作 中可开关虚拟按键或编辑布局"),
      pointer("viewer-look", ["单指拖动（浏览时）"], "转动视角"),
    ],
  }] : [];
  return [
    {
      id: "touch-view",
      title: "视角与选择",
      entries: [
        pointer("viewer-select", ["单指轻触"], "选择 Actor 或场景物件"),
        pointer("camera-pan", ["双指拖动"], "平移视角"),
        pointer("camera-rotate", ["双指旋转"], "转动视角"),
        pointer("camera-zoom", ["双指捏合"], "推近或拉远视角"),
      ],
    },
    {
      id: "touch-edit",
      title: "编辑操作",
      entries: [
        pointer("tool-use", ["单指轻触"], "使用当前工具"),
        pointer("tool-stroke", ["单指拖动"], "连续放置、涂装或删除物件"),
        pointer("selection-drag", ["单指拖动已选物件"], "移动选择"),
        pointer("transform-drag", ["单指拖动手柄"], "移动、旋转或缩放选择"),
      ],
    },
    ...virtual,
    {
      id: "touch-controls",
      title: "界面控件",
      entries: [
        pointer("toolbar-tools", ["轻触顶部按钮"], "切换编辑模式、工具、撤销、重做或保存"),
        pointer("panel-actions", ["轻触面板按钮"], "对选择或区域执行操作"),
        pointer("tree-actions", ["轻触更多按钮"], "打开项目文件操作"),
        pointer("history-jump", ["轻触跳转"], "恢复到指定历史状态"),
      ],
    },
  ];
}

/** Build the full reference from the active input vocabulary and bindings. */
export function shortcutSections(
  bindings: ShortcutBindings,
  mode: InputInterfaceMode = "desktop",
  virtualControls = false,
): readonly ShortcutSection[] {
  if (mode === "touch") return touchShortcutSections(virtualControls);
  return [
    {
      id: "view",
      title: "全局与视角",
      entries: [
        commandShortcut("help", "查看完整键位", bindings),
        shortcut("fullscreen", ["F11"], "进入或退出浏览器全屏", "浏览器保留键位"),
        shortcut("close-overlay", ["Esc"], "关闭当前对话框或浮层", "界面固定键位"),
        commandShortcut("edit-mode", "进入或退出编辑模式", bindings),
        commandShortcut("tower-module-settings", "打开推塔射击模块设置", bindings, "仅编辑状态下的推塔射击模式"),
        commandShortcut("home", "返回默认视角", bindings),
        commandShortcut("viewer-focus", "聚焦选中的 Actor", bindings, "仅浏览状态"),
        pointer("camera-look", ["右键拖动"], "转动视角"),
        commandShortcut("camera-forward", "相机前进", bindings),
        commandShortcut("camera-left", "相机左移", bindings),
        commandShortcut("camera-backward", "相机后退", bindings),
        commandShortcut("camera-right", "相机右移", bindings),
        commandShortcut("camera-up", "升高相机", bindings),
        commandShortcut("camera-down", "降低相机", bindings),
        commandShortcut("camera-boost", "加速移动相机", bindings),
        pointer("camera-speed", ["滚轮"], "调整相机移动速度"),
      ],
    },
    {
      id: "tools",
      title: "编辑工具",
      entries: [
        ...EDIT_TOOLS.map((tool) => commandShortcut(
          `tool-${tool.id}` as ShortcutCommandId,
          `切换到${tool.label}工具`,
          bindings,
        )),
        pointer("tool-use", ["左键", "左键拖动"], "使用当前工具；放置、涂装和删除可连续操作"),
        pointer("selection-add", ["Shift+左键"], "选择工具下加选物件"),
        pointer("selection-toggle", ["Ctrl+左键"], "选择工具下切换物件"),
        commandPointerShortcut("selection-drill", "左键", "钻取对象成员", bindings, "仅对象成员可用"),
        pointer("paint-pick", ["Ctrl+左键"], "涂装工具下吸取颜色"),
        pointer("region-draw", ["中键拖动", "中键点两次"], "创建区域选框"),
        pointer("edit-menu", ["右键单击"], "打开当前物件或编辑操作面板"),
      ],
    },
    {
      id: "selection",
      title: "选择与区域",
      entries: [
        commandShortcut("editor-move-left", "按当前视角向左移动选中物件或当前拖动一格", bindings),
        commandShortcut("editor-move-right", "按当前视角向右移动选中物件或当前拖动一格", bindings),
        commandShortcut("editor-move-forward", "按当前视角向前移动选中物件或当前拖动一格", bindings),
        commandShortcut("editor-move-backward", "按当前视角向后移动选中物件或当前拖动一格", bindings),
        commandShortcut("editor-move-up", "向上移动选中物件或区域面一格", bindings),
        commandShortcut("editor-move-down", "向下移动选中物件或区域面一格", bindings),
        commandShortcut("editor-rotate-clockwise", "顺时针旋转", bindings, "变换工具外"),
        commandShortcut("editor-rotate-counterclockwise", "逆时针旋转", bindings, "变换工具外"),
        commandShortcut("selection-parameters", "打开选中物件的属性设置", bindings, "仅支持带自定义属性的同类物件"),
        commandShortcut("editor-delete", "删除选中物件或选区内容", bindings),
        pointer("region-resize", ["滚轮"], "调整区域选框当前面"),
        commandShortcut("region-apply", "用当前工具处理区域选框", bindings),
        commandShortcut("editor-cancel", "取消当前操作或清除选择", bindings),
      ],
    },
    {
      id: "transform-clipboard",
      title: "变换与剪贴板",
      entries: [
        ...TRANSFORM_MODES.map((mode) => commandShortcut(
          `transform-${mode.id}` as ShortcutCommandId,
          `变换器切换到${mode.label}`,
          bindings,
        )),
        pointer("transform-snap", ["Ctrl+拖动"], "临时关闭变换吸附"),
        commandShortcut("editor-copy", "复制选中物件或区域", bindings),
        commandShortcut("editor-cut", "剪切选中物件", bindings),
        commandShortcut("editor-paste", "开始粘贴", bindings),
        commandShortcut("editor-duplicate", "向上复制选中物件一格", bindings),
        pointer("paste-place", ["左键"], "放下当前粘贴内容"),
      ],
    },
    {
      id: "history-file",
      title: "历史与文件",
      entries: [
        commandShortcut("editor-undo", "撤销", bindings),
        commandShortcut("editor-redo", "重做", bindings),
        commandShortcut("editor-save", "保存修改", bindings),
      ],
    },
    {
      id: "workspace",
      title: "文件目录（焦点位于文件树时）",
      entries: [
        commandShortcut("tree-open", "打开选中的地图", bindings),
        commandShortcut("tree-rename", "重命名单个选中的文件或文件夹", bindings),
        commandShortcut("tree-delete", "删除选中的文件或文件夹", bindings),
        commandShortcut("tree-clear", "清除文件树选择", bindings),
        commandShortcut("tree-cut", "剪切选中项", bindings),
        commandShortcut("tree-copy", "复制选中项", bindings),
        commandShortcut("tree-paste", "粘贴到当前文件夹", bindings),
        commandShortcut("tree-all", "选择文件树中的全部可见项", bindings),
      ],
    },
  ];
}

/** Default reference retained for callers that render a static document. */
export const SHORTCUT_SECTIONS = shortcutSections(DEFAULT_SHORTCUT_BINDINGS);

export interface ShortcutContext {
  hasScene: boolean;
  editing: boolean;
  tool: EditTool;
  selectionCount: number;
  viewerSelection: boolean;
  hasRegion: boolean;
  dragKind: EditDrag["kind"] | null;
  awaitingRegionPoint: boolean;
  pasting: boolean;
  hasClipboard: boolean;
  prefabPlacement: boolean;
  pendingPair: boolean;
  connecting: boolean;
  canUndo: boolean;
  canRedo: boolean;
  objectDrillAvailable: boolean;
  canOpenSelectionParameters: boolean;
  canOpenTowerModuleSettings: boolean;
}

const TOOL_ACTION: Readonly<Record<EditTool, string>> = {
  select: "选择物件；拖动已选物件可移动",
  place: "放置物件；拖动可连续放置",
  paint: "涂装物件；按 Ctrl 可吸取颜色",
  erase: "删除物件；拖动可连续删除",
  transform: "选择物件或拖动变换手柄",
  connect: "选择要连接的主件",
};

const TOUCH_TOOL_ACTION: Readonly<Record<EditTool, string>> = {
  select: "轻触选择物件；拖动已选物件可移动",
  place: "轻触放置物件；拖动可连续放置",
  paint: "轻触涂装物件；拖动可连续涂装",
  erase: "轻触删除物件；拖动可连续删除",
  transform: "轻触选择物件或拖动变换手柄",
  connect: "轻触要连接的主件",
};

function keysFor(commands: readonly ShortcutCommandId[], bindings: ShortcutBindings): string[] {
  return commands.flatMap((command) => shortcutLabels(command, bindings));
}

/** A deliberately small, priority-ordered set for the viewport corner. */
// 中文：按优先级返回最多 4 条视口角提示，随编辑状态变化。
export function contextualShortcuts(
  context: ShortcutContext,
  bindings: ShortcutBindings = DEFAULT_SHORTCUT_BINDINGS,
  mode: InputInterfaceMode = "desktop",
): readonly ShortcutEntry[] {
  if (!context.hasScene) return [];

  if (mode === "touch") {
    if (!context.editing) return [
      pointer("viewer-select", ["单指轻触"], "选择 Actor"),
      pointer("camera-touch", ["双指拖动 / 旋转 / 捏合"], "平移、转动或缩放视角"),
    ];
    if (context.prefabPlacement) return [
      pointer("prefab-place", ["单指轻触"], "放置当前预制件"),
      pointer("prefab-cancel", ["再次轻触预制件按钮"], "取消放置"),
    ];
    if (context.pasting) return [pointer("paste-place", ["单指轻触"], "放下当前粘贴内容")];
    if (context.pendingPair) return [pointer("pair-place", ["单指轻触"], "放置功能套件的配对件")];
    if (context.connecting) return [pointer("connect-pick", ["单指轻触"], "选择子件；再次轻触主件结束连接")];
    if (context.awaitingRegionPoint) return [];
    if (context.dragKind === "region" || context.dragKind === "face") {
      return [pointer("region-drag", ["单指拖动"], "调整区域选框")];
    }
    if (context.dragKind === "move") return [pointer("selection-drag", ["单指拖动"], "移动选中物件")];
    if (context.dragKind === "stroke") return [pointer("tool-stroke", ["单指拖动"], TOUCH_TOOL_ACTION[context.tool])];
    if (context.hasRegion) return [
      pointer("region-handle", ["单指拖动面手柄"], "调整区域选框"),
      pointer("region-action", ["轻触面板按钮"], "填充、涂装、选中或清除区域"),
    ];
    if (context.tool === "transform" && context.selectionCount > 0) return [
      pointer("transform-modes", ["轻触变换按钮"], "切换移动、旋转或缩放"),
      pointer("transform-drag", ["单指拖动手柄"], "变换选中物件"),
    ];
    if (context.selectionCount > 0) return [
      pointer("selection-drag", ["单指拖动"], "移动选中物件"),
      pointer("selection-actions", ["轻触面板按钮"], "复制、旋转或删除选择"),
    ];
    return [
      pointer("tool-primary", ["单指轻触", "单指拖动"], TOUCH_TOOL_ACTION[context.tool]),
      pointer("camera-touch", ["双指拖动 / 旋转 / 捏合"], "平移、转动或缩放视角"),
    ];
  }

  const editMode = commandShortcut("edit-mode", "进入或退出编辑模式", bindings);
  const viewerFocus = commandShortcut("viewer-focus", "聚焦选中的 Actor", bindings, "仅浏览状态");
  const editorCancel = commandShortcut("editor-cancel", "取消当前操作或清除选择", bindings);
  const editorCopy = commandShortcut("editor-copy", "复制选中物件或区域", bindings);
  const editorDelete = commandShortcut("editor-delete", "删除选中物件或选区内容", bindings);
  const editorPaste = commandShortcut("editor-paste", "开始粘贴", bindings);
  const editorSave = commandShortcut("editor-save", "保存修改", bindings);
  const editorUndo = commandShortcut("editor-undo", "撤销", bindings);
  const editorRedo = commandShortcut("editor-redo", "重做", bindings);
  const selectionParameters = commandShortcut(
    "selection-parameters",
    "选中模块属性设置（部分）",
    bindings,
  );
  const towerModuleSettings = commandShortcut(
    "tower-module-settings",
    "设置经济等（推塔射击专用）",
    bindings,
  );
  const selectionDrill = commandPointerShortcut(
    "selection-drill",
    "左键",
    "钻取对象成员",
    bindings,
  );
  const editorMove = shortcut("editor-move", keysFor([
    "editor-move-left", "editor-move-right", "editor-move-forward", "editor-move-backward", "editor-move-up", "editor-move-down",
  ], bindings), "按当前视角逐格移动选中物件");
  const liveArrowNudge = shortcut("live-arrow-nudge", keysFor([
    "editor-move-left", "editor-move-right", "editor-move-forward", "editor-move-backward",
  ], bindings), "按当前视角逐格微调当前框选或拖动");
  const editorRotate = shortcut("editor-rotate", keysFor([
    "editor-rotate-clockwise", "editor-rotate-counterclockwise",
  ], bindings), "顺时针或逆时针旋转", "变换工具外");
  const regionResize = shortcut("region-resize", ["滚轮", ...keysFor(["editor-move-up", "editor-move-down"], bindings)], "调整区域选框当前面");
  const regionApply = commandShortcut("region-apply", "用当前工具处理区域选框", bindings);

  if (!context.editing) {
    const hints = [
      pointer("viewer-select", ["左键"], "选择 Actor"),
      ...(context.viewerSelection ? [viewerFocus, pointer("viewer-menu", ["右键单击"], "查看选中 Actor 的详情")] : []),
      pointer("camera-look", ["右键拖动"], "转动视角"),
      shortcut("camera-move", keysFor([
        "camera-forward", "camera-left", "camera-backward", "camera-right", "camera-up", "camera-down",
      ], bindings), "移动相机"),
      editMode,
    ];
    return hints.slice(0, 4);
  }

  if (context.prefabPlacement) return [
    pointer("prefab-place", ["左键"], "放置当前预制件；按 Shift 保持连续放置"),
    shortcut("prefab-rotate", editorRotate.keys, "旋转待放置预制件"),
    editorCancel,
  ];
  if (context.pasting) return [
    pointer("paste-place", ["左键"], "放下当前粘贴内容"),
    shortcut("paste-rotate", editorRotate.keys, "旋转当前粘贴内容"),
    editorCancel,
  ];
  if (context.pendingPair) return [pointer("pair-place", ["左键"], "放置功能套件的配对件"), editorCancel];
  if (context.connecting) return [pointer("connect-pick", ["左键"], "选择子件；再次点击主件结束连接"), editorCancel];
  if (context.awaitingRegionPoint) return [
    pointer("region-second-point", ["中键单击"], "确定区域选框第二点"),
    liveArrowNudge,
    editorCancel,
  ];
  if (context.dragKind === "region" || context.dragKind === "face") {
    return [
      liveArrowNudge,
      shortcut("region-drag-height", keysFor(["editor-move-up", "editor-move-down"], bindings), "升高或降低正在调整的区域面"),
    ];
  }
  if (context.dragKind === "move") return [
    pointer("selection-drag", ["左键拖动"], "移动选中物件"),
    liveArrowNudge,
  ];
  if (context.dragKind === "stroke") return [pointer("tool-stroke", ["左键拖动"], TOOL_ACTION[context.tool])];
  if (context.hasRegion) return [regionApply, regionResize, editorDelete, editorCancel];
  const settingHints = [
    ...(context.objectDrillAvailable && (context.tool === "select" || context.tool === "transform") ? [selectionDrill] : []),
    ...(context.canOpenSelectionParameters ? [selectionParameters] : []),
    ...(context.canOpenTowerModuleSettings ? [towerModuleSettings] : []),
  ];
  if (context.tool === "transform" && context.selectionCount > 0) {
    return [
      ...settingHints,
      shortcut("transform-modes", keysFor(["transform-translate", "transform-rotate", "transform-scale"], bindings), "切换移动、旋转或缩放"),
      pointer("transform-drag", ["左键拖动"], "拖动变换手柄"),
      pointer("transform-snap", ["Ctrl+拖动"], "临时关闭变换吸附"),
      editorDelete,
    ].slice(0, 4);
  }
  if (context.selectionCount > 0) return [
    ...settingHints, editorMove, editorRotate, editorCopy, editorDelete,
  ].slice(0, 4);

  return [
    ...settingHints,
    pointer("tool-primary", ["左键", "左键拖动"], TOOL_ACTION[context.tool]),
    pointer("region-draw", ["中键拖动", "中键点两次"], "创建区域选框"),
    ...(context.hasClipboard ? [editorPaste] : []),
    ...(context.canUndo ? [editorUndo] : context.canRedo ? [editorRedo] : [editorSave]),
    editMode,
  ].slice(0, 4);
}

/** The keyboard fields used by the global shortcut-help listener. */
export interface ShortcutHelpKeystroke {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  target: EventTarget | null;
}

/** Whether an unclaimed key press should toggle the shortcut reference. */
export function shouldOpenShortcutHelp(event: ShortcutHelpKeystroke, bindings?: ShortcutBindings): boolean {
  if (event.repeat || !shortcutMatches(event, "help", bindings)) return false;
  const barePrintable = event.key.length === 1
    && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  if (!barePrintable) return true;
  return !isTextEntryTarget(event.target) && !isTextEntryTarget(document.activeElement);
}
