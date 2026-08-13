import type { EditDrag } from "../editor/drag";
import { EDIT_TOOLS, TRANSFORM_MODES, type EditTool } from "../state/editorStore";

/** One command as it appears in both the F2 reference and compact hints. */
export interface ShortcutEntry {
  id: string;
  /** Alternatives are separate labels; a chord such as Ctrl+E stays together. */
  keys: readonly string[];
  action: string;
  note?: string;
}

export interface ShortcutSection {
  id: string;
  title: string;
  entries: readonly ShortcutEntry[];
}

function shortcut(id: string, keys: readonly string[], action: string, note?: string): ShortcutEntry {
  return { id, keys, action, ...(note ? { note } : {}) };
}

const HELP = shortcut("help", ["F2"], "查看完整键位");
const FULLSCREEN = shortcut("fullscreen", ["F11"], "进入或退出浏览器全屏");
const CLOSE_OVERLAY = shortcut("close-overlay", ["Esc"], "关闭当前对话框或浮层");
const EDIT_MODE = shortcut("edit-mode", ["Ctrl+E"], "进入或退出编辑模式");
const HOME = shortcut("home", ["Home"], "返回默认视角");
const CAMERA_MOVE = shortcut("camera-move", ["W", "A", "S", "D"], "水平移动相机");
const CAMERA_VERTICAL = shortcut("camera-vertical", ["E", "Q"], "升高或降低相机");
const CAMERA_BOOST = shortcut("camera-boost", ["Shift"], "加速移动相机");
const CAMERA_PRECISE = shortcut("camera-precise", ["Alt"], "精细移动相机");
const CAMERA_LOOK = shortcut("camera-look", ["右键拖动"], "转动视角");
const CAMERA_SPEED = shortcut("camera-speed", ["滚轮"], "调整相机移动速度");
const VIEWER_FOCUS = shortcut("viewer-focus", ["F"], "聚焦选中的 Actor", "仅浏览状态");

const EDITOR_UNDO = shortcut("editor-undo", ["Ctrl+Z"], "撤销");
const EDITOR_REDO = shortcut("editor-redo", ["Ctrl+Y", "Ctrl+Shift+Z"], "重做");
const EDITOR_SAVE = shortcut("editor-save", ["Ctrl+S"], "保存修改");
const EDITOR_COPY = shortcut("editor-copy", ["Ctrl+C"], "复制选中物件或区域");
const EDITOR_CUT = shortcut("editor-cut", ["Ctrl+X"], "剪切选中物件");
const EDITOR_PASTE = shortcut("editor-paste", ["Ctrl+V"], "开始粘贴");
const EDITOR_DUPLICATE = shortcut("editor-duplicate", ["Ctrl+D"], "向上复制选中物件一格");
const EDITOR_DELETE = shortcut("editor-delete", ["Delete", "Backspace"], "删除选中物件");
const EDITOR_CANCEL = shortcut("editor-cancel", ["Esc"], "取消当前操作或清除选择");
const EDITOR_ROTATE = shortcut("editor-rotate", ["R", "Shift+R"], "顺时针或逆时针旋转", "变换工具外");
const EDITOR_MOVE = shortcut("editor-move", ["方向键", "PageUp", "PageDown"], "逐格移动选中物件");
const REGION_MODE = shortcut("region-mode", ["B"], "切换区域模式");
const REGION_DRAW = shortcut("region-draw", ["Shift+左键拖动"], "临时创建区域选框");
const REGION_RESIZE = shortcut("region-resize", ["滚轮", "PageUp", "PageDown"], "调整区域选框当前面");
const REGION_APPLY = shortcut("region-apply", ["Enter"], "用当前工具处理区域选框");
const TRANSFORM_SNAP = shortcut("transform-snap", ["Alt+拖动"], "临时关闭变换吸附");
const PASTE_PLACE = shortcut("paste-place", ["左键"], "放下当前粘贴内容");
const PASTE_ROTATE = shortcut("paste-rotate", ["R", "Shift+R"], "旋转当前粘贴内容");
const PAIR_PLACE = shortcut("pair-place", ["左键"], "放置功能套件的配对件");
const CONNECT_PICK = shortcut("connect-pick", ["左键"], "选择子件；再次点击主件结束连接");

const EDIT_TOOL_SHORTCUTS: readonly ShortcutEntry[] = EDIT_TOOLS.map((tool) => shortcut(
  `tool-${tool.id}`,
  [tool.key],
  `切换到${tool.label}工具`,
));

const TRANSFORM_MODE_SHORTCUTS: readonly ShortcutEntry[] = TRANSFORM_MODES.map((mode) => shortcut(
  `transform-${mode.id}`,
  [mode.key],
  `变换器切换到${mode.label}`,
));

/** Complete reference, with tool and transformer keys derived from runtime tables. */
export const SHORTCUT_SECTIONS: readonly ShortcutSection[] = [
  {
    id: "view",
    title: "全局与视角",
    entries: [HELP, FULLSCREEN, CLOSE_OVERLAY, EDIT_MODE, HOME, VIEWER_FOCUS, CAMERA_LOOK, CAMERA_MOVE, CAMERA_VERTICAL, CAMERA_BOOST, CAMERA_PRECISE, CAMERA_SPEED],
  },
  {
    id: "tools",
    title: "编辑工具",
    entries: [
      ...EDIT_TOOL_SHORTCUTS,
      shortcut("tool-use", ["左键", "左键拖动"], "使用当前工具；放置、涂装和删除可连续操作"),
      shortcut("selection-add", ["Shift+左键"], "选择工具下加选物件"),
      shortcut("selection-toggle", ["Ctrl+左键"], "选择工具下切换物件"),
      shortcut("paint-pick", ["Alt+左键"], "涂装工具下吸取颜色"),
      REGION_MODE,
      REGION_DRAW,
      shortcut("edit-menu", ["右键单击"], "打开当前物件或编辑操作面板"),
    ],
  },
  {
    id: "selection",
    title: "选择与区域",
    entries: [EDITOR_MOVE, EDITOR_ROTATE, EDITOR_DELETE, REGION_RESIZE, REGION_APPLY, EDITOR_CANCEL],
  },
  {
    id: "transform-clipboard",
    title: "变换与剪贴板",
    entries: [
      ...TRANSFORM_MODE_SHORTCUTS,
      TRANSFORM_SNAP,
      EDITOR_COPY,
      EDITOR_CUT,
      EDITOR_PASTE,
      EDITOR_DUPLICATE,
      PASTE_ROTATE,
    ],
  },
  {
    id: "history-file",
    title: "历史与文件",
    entries: [EDITOR_UNDO, EDITOR_REDO, EDITOR_SAVE],
  },
  {
    id: "workspace",
    title: "地图目录（焦点位于文件树时）",
    entries: [
      shortcut("tree-open", ["Enter"], "打开选中的地图"),
      shortcut("tree-rename", ["F2"], "重命名单个选中的文件或文件夹"),
      shortcut("tree-delete", ["Delete"], "删除选中的文件或文件夹"),
      shortcut("tree-clear", ["Esc"], "清除文件树选择"),
      shortcut("tree-cut", ["Ctrl+X"], "剪切选中项"),
      shortcut("tree-copy", ["Ctrl+C"], "复制选中项"),
      shortcut("tree-paste", ["Ctrl+V"], "粘贴到当前文件夹"),
      shortcut("tree-all", ["Ctrl+A"], "选择文件树中的全部可见项"),
    ],
  },
];

export interface ShortcutContext {
  hasScene: boolean;
  editing: boolean;
  tool: EditTool;
  selectionCount: number;
  viewerSelection: boolean;
  hasRegion: boolean;
  dragKind: EditDrag["kind"] | null;
  pasting: boolean;
  hasClipboard: boolean;
  pendingPair: boolean;
  connecting: boolean;
  canUndo: boolean;
  canRedo: boolean;
}

const TOOL_ACTION: Readonly<Record<EditTool, string>> = {
  select: "选择物件；拖动已选物件可移动",
  place: "放置物件；拖动可连续放置",
  paint: "涂装物件；按 Alt 可吸取颜色",
  erase: "删除物件；拖动可连续删除",
  transform: "选择物件或拖动变换手柄",
  connect: "选择要连接的主件",
};

/** Small, priority-ordered set for the viewport corner. */
export function contextualShortcuts(context: ShortcutContext): readonly ShortcutEntry[] {
  if (!context.hasScene) return [];

  if (!context.editing) {
    const hints = [
      shortcut("viewer-select", ["左键"], "选择 Actor"),
      ...(context.viewerSelection ? [VIEWER_FOCUS] : []),
      CAMERA_LOOK,
      CAMERA_MOVE,
      EDIT_MODE,
    ];
    return hints.slice(0, 4);
  }

  if (context.pasting) return [PASTE_PLACE, PASTE_ROTATE, EDITOR_CANCEL];
  if (context.pendingPair) return [PAIR_PLACE, EDITOR_CANCEL];
  if (context.connecting) return [CONNECT_PICK, EDITOR_CANCEL];

  if (context.dragKind === "region" || context.dragKind === "face") {
    return [shortcut("region-drag-height", ["PageUp", "PageDown"], "升高或降低正在调整的区域面")];
  }
  if (context.dragKind === "move") return [shortcut("selection-drag", ["左键拖动"], "移动选中物件")];
  if (context.dragKind === "stroke") return [shortcut("tool-stroke", ["左键拖动"], TOOL_ACTION[context.tool])];

  if (context.hasRegion) return [REGION_APPLY, REGION_RESIZE, EDITOR_COPY, EDITOR_CANCEL];

  if (context.tool === "transform" && context.selectionCount > 0) {
    return [
      shortcut("transform-modes", TRANSFORM_MODES.map((mode) => mode.key), "切换移动、旋转或缩放"),
      shortcut("transform-drag", ["左键拖动"], "拖动变换手柄"),
      TRANSFORM_SNAP,
      EDITOR_DELETE,
    ];
  }

  if (context.selectionCount > 0) return [EDITOR_MOVE, EDITOR_ROTATE, EDITOR_COPY, EDITOR_DELETE];

  return [
    shortcut("tool-primary", ["左键", "左键拖动"], TOOL_ACTION[context.tool]),
    REGION_MODE,
    ...(context.hasClipboard ? [EDITOR_PASTE] : []),
    ...(context.canUndo ? [EDITOR_UNDO] : context.canRedo ? [EDITOR_REDO] : [EDITOR_SAVE]),
    EDIT_MODE,
  ].slice(0, 4);
}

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
export function shouldOpenShortcutHelp(event: ShortcutHelpKeystroke): boolean {
  return (event.key === "F2" || event.code === "F2")
    && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.repeat;
}
