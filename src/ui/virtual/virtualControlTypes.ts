// 中文：虚拟按键系统的共享契约——控件 ID、布局数据形状、相机宿主接口与上下文。
import type { EditTool } from "../../state/editorStore";
import type { ShortcutCommandId } from "../../state/shortcutStore";

/**
 * The touch-only control surface.
 *
 * Every id names one on-screen control the user can move, resize, fade or hide.
 * Desktop never renders any of them: visibility is decided by
 * `useVirtualControlsStore().mode` together with the capability-only touch
 * default, never by the live input vocabulary, which flips on a single key or
 * mouse press.
 */
export type VirtualControlId =
  // Camera — always available while the viewport shows something.
  | "move-stick"
  | "look-pad"
  | "fly-up"
  | "fly-down"
  | "boost"
  | "speed"
  | "home"
  | "focus"
  | "more"
  // Editor — only while editing a writable model.
  | "edit-toggle"
  | "tool-picker"
  | "undo"
  | "redo"
  | "delete"
  | "rotate-cw"
  | "rotate-ccw"
  | "cancel"
  | "region-mode"
  | "region-apply"
  | "shift"
  | "ctrl"
  | "drill"
  | "nudge-pad"
  | "copy"
  | "cut"
  | "paste"
  | "duplicate"
  | "params"
  | "tower"
  | "save"
  | "menu"
  | "inspector";

/**
 * How a control behaves under a finger.
 *
 * - `stick`  analog joystick; reports a clamped vector while held.
 * - `pad`    relative drag surface; reports pixel deltas (camera look).
 * - `hold`   active while pressed (fly up/down).
 * - `toggle` flips a latch on each tap (boost, Shift, Ctrl, region mode, drill).
 * - `tap`    runs one `ShortcutCommandId` per press, optionally auto-repeating.
 * - `speed`  two halves (− / +) that step the camera's travel speed.
 * - `dpad`   six editor directions (`editor-move-*`), auto-repeating.
 * - `tools`  opens a picker of the six edit tools.
 * - `more`   opens the sheet listing every command, plus layout editing.
 */
export type VirtualControlKind = "stick" | "pad" | "hold" | "toggle" | "tap" | "speed" | "dpad" | "tools" | "more";

export type VirtualControlGroup = "camera" | "edit";

/** The ephemeral latches a `toggle` control drives (see `virtualInputStore`). */
export type VirtualLatchId = "boost" | "shift" | "ctrl" | "drill" | "regionMode";

export interface VirtualControlDefinition {
  id: VirtualControlId;
  kind: VirtualControlKind;
  group: VirtualControlGroup;
  /** Short on-screen label (Simplified Chinese, matching the rest of the UI). */
  label: string;
  /** Accessible name and help text. */
  description: string;
  /** For `tap`: the command dispatched through the editor's command path. */
  command?: ShortcutCommandId;
  /** For `toggle`: the latch flipped. */
  latch?: VirtualLatchId;
  /** For `hold`: the world-vertical direction while pressed. */
  vertical?: 1 | -1;
  /** Auto-repeat while held (tap / dpad / speed), like a held keyboard key. */
  repeat?: boolean;
  /** Box width and height in CSS px at scale 1 (before the global scale). */
  width: number;
  height: number;
  /** Hidden until the user pins it in the layout editor; still reachable from the 更多 sheet. */
  defaultHidden?: boolean;
}

export type VirtualAnchor = "top-left" | "top-right" | "bottom-left" | "bottom-right";
export type VirtualLayoutOrientation = "landscape" | "portrait";
export type VirtualControlsMode = "auto" | "on" | "off";

/**
 * Where one control sits, as CSS px from its anchor corner of the viewport
 * stage to the control's nearest edges. Thumb reach is measured from the
 * screen edge, so an edge offset survives rotation and resizing far better
 * than a fraction of the stage would; the renderer clamps it on screen.
 */
export interface VirtualControlPlacement {
  anchor: VirtualAnchor;
  /** Horizontal distance from the anchor's vertical edge, >= 0. */
  x: number;
  /** Vertical distance from the anchor's horizontal edge, >= 0. */
  y: number;
  /** Per-control size multiplier, VIRTUAL_SCALE_RANGE. */
  scale: number;
  /** Per-control opacity, VIRTUAL_OPACITY_RANGE. */
  opacity: number;
  hidden: boolean;
}

export type VirtualControlLayout = Partial<Record<VirtualControlId, VirtualControlPlacement>>;

export const VIRTUAL_SCALE_RANGE = { min: 0.8, max: 2 } as const;
export const VIRTUAL_OPACITY_RANGE = { min: 0.2, max: 1 } as const;
export const VIRTUAL_GLOBAL_SCALE_RANGE = { min: 0.8, max: 1.5 } as const;
export const VIRTUAL_GLOBAL_OPACITY_RANGE = { min: 0.3, max: 1 } as const;
/** Kept clear of the stage edge so a control never sits under a system edge swipe. */
export const VIRTUAL_EDGE_MARGIN = 8;

export interface StageSize {
  width: number;
  height: number;
}

/** Pixel box of a placed control inside the stage. */
export interface PlacedRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The camera half of `SceneController` as the overlay sees it. Every method is
 * touch-only plumbing: none of them is reached from a keyboard or mouse path.
 */
export interface VirtualCameraHost {
  /** Analog stick: x = strafe right, z = forward, each in [-1, 1]; magnitude above 1 is clamped. */
  setVirtualMove(x: number, z: number): void;
  /** World vertical travel while a fly button is held: -1, 0 or 1. */
  setVirtualVertical(y: number): void;
  /** Turn the view by a pixel delta, with the same yaw/pitch maths and clamp as a mouse right-drag. */
  virtualLook(deltaX: number, deltaY: number): void;
  /**
   * While true, a single new finger on the canvas turns the view instead of
   * editing: set while any camera control (move stick or look pad) is held,
   * so a resting finger can never silently place, paint or erase.
   */
  setVirtualStickActive(active: boolean): void;
  /** Step travel speed like wheel notches; positive is faster. */
  nudgeCameraSpeed(steps: number): void;
  /** Current travel speed, for the 速度 readout. */
  readonly speed: number;
}

/** What the viewport is doing, as far as control availability is concerned. */
export interface VirtualControlsContext {
  hasScene: boolean;
  /** Edit mode is on. */
  editing: boolean;
  /** Edit mode is on and the session is writable (not read-only). */
  editable: boolean;
  /**
   * A cooperative edit job (a big region fill or erase) owns the model. App
   * refuses every gesture-blocked command but 应用 while it runs.
   */
  editJobActive: boolean;
  /** Whether edit mode can be toggled at all (a scene, writable, no Prefab stage). */
  canToggleEditing: boolean;
  tool: EditTool;
  selectionCount: number;
  hasRegion: boolean;
  /**
   * A region gesture may start: false while a paste, Prefab placement, kit
   * pair or connection owns the press (the controller's drag mode is "single").
   */
  regionAvailable: boolean;
  /** A press-and-drag gesture or a waiting second region corner is live. */
  dragActive: boolean;
  /** The live gesture is a region corner waiting for its second point; 取消 is how it is dropped. */
  awaitingRegionPoint: boolean;
  canUndo: boolean;
  canRedo: boolean;
  /** The clipboard holds something to paste. */
  canPaste: boolean;
  /** 推塔射击 (game mode 21) only. */
  towerAvailable: boolean;
  /** The edit menu is reachable (设置 → 选中面板 = 右键菜单). */
  menuAvailable: boolean;
  /**
   * The 选中内容 side panel exists in this session (the other 选中面板 setting).
   * On a phone its collapsed rail floats over the viewport's top-right corner,
   * so while the overlay is up the rail stands down and 详情 replaces it.
   */
  selectionPanelAvailable: boolean;
  /**
   * A viewer pick exists for 聚焦. Viewer only: entering edit mode retires the
   * viewer pick, and `viewer-focus` acts on nothing else.
   */
  canFocus: boolean;
}

export type VirtualAvailability = "hidden" | "disabled" | "enabled";

/** Everything the overlay needs from the app beyond the camera host. */
export interface VirtualControlsActions {
  /** Run one editor/viewport command exactly as its keyboard binding would. */
  runCommand(command: ShortcutCommandId, options: { repeat: boolean }): void;
  /** Open the edit menu at a client point (only when `menuAvailable`). */
  openMenu(point: { x: number; y: number }): void;
  /** Open the complete operation reference. */
  openHelp(): void;
  /** Expand or collapse the 选中内容 side panel. */
  toggleSelectionPanel(): void;
}
