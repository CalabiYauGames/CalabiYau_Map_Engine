import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { MapGrid } from "../data/mapGrid";
import type { ActorCustomParams, MapLinks } from "../api/contracts";
import { DEFAULT_PAINT_ITEM_ID } from "../tools/imageMap/paintBlocks";
import type { Cell, CellBox } from "../editor/cells";
import { DEFAULT_DYE_COLOR, MOSA_SETTINGS_ITEM_ID, type PersistentTransformMode } from "../editor/actors";
import { isLinearRgb, linearRgb } from "../editor/linearColor";
import {
  DEFAULT_PLACE_BRUSH_POLICY,
  defaultBrushSettings,
  normalizeBrushSettings,
  normalizePlaceBrushPolicy,
  transitionBrushSettings,
  type BrushSettings,
  type BrushTool,
  type PlaceBrushPolicy,
} from "../editor/brush";
import type { EditDrag } from "../editor/drag";
import type { RegionFace } from "../editor/region";
import { DEFAULT_SNAP, type GizmoSnap, type TransformMode } from "../editor/gizmo";
import { EditorModel, type FillMode } from "../editor/model";
import { normalizeBuildPlaneValue } from "../editor/buildPlane";
import { DEFAULT_MOVE_STEP, normalizeMoveStep } from "../editor/moveCommands";
import {
  hasRenderChanges,
  mergeRenderDeltas,
  type RenderDelta,
  type RevisionVector,
} from "../editor/editDelta";

// 中文：编辑器状态仓库——工具、笔刷、选区、变换器与会话历史句柄。

/**
 * What a click does.
 *
 * Five verbs rather than a modifier soup, because the cursor has to say which
 * one is armed before the click happens. Erasing and painting are their own
 * tools for the same reason they are in every tile editor: they are the two
 * operations a user repeats hundreds of times, and holding a chord for each is
 * what makes an editor tiring.
 *
 * The transformer is the odd one out: it does not change what a click
 * *creates*, it puts handles on what is already selected. It earns a place
 * beside the other four because it is the one mode in which a drag in the
 * viewport means "move this exactly", which is not a thing any of the other
 * four can be asked for. It sits third, straight after the two tools that make
 * a selection, because adjusting what was just picked or placed is the step
 * that most often follows them; 涂装 and 删除 come after it.
 */
// 中文：点击工具（选择/放置/变换/涂装/删除/连接）。
export type EditTool = "select" | "place" | "paint" | "erase" | "transform" | "connect";

// 中文：工具列表及各自的快捷键，供工具栏与快捷键绑定使用。
export const EDIT_TOOLS: readonly { id: EditTool; label: string; key: string }[] = [
  { id: "select", label: "选择", key: "1" },
  { id: "place", label: "放置", key: "2" },
  { id: "transform", label: "变换器", key: "3" },
  { id: "paint", label: "涂装", key: "4" },
  { id: "erase", label: "删除", key: "5" },
  { id: "connect", label: "连接", key: "6" },
];

/** What the transformer's handles do, and the key that arms each. */
// 中文：变换器模式（移动/旋转/缩放）及其快捷键与操作提示。
export const TRANSFORM_MODES: readonly { id: TransformMode; label: string; key: string; hint: string }[] = [
  { id: "translate", label: "移动", key: "Q", hint: "沿轴或平面拖动，微调位置" },
  { id: "rotate", label: "旋转", key: "E", hint: "绕轴任意角度旋转" },
  { id: "scale", label: "缩放", key: "R", hint: "沿轴或整体缩放；拖到中心即为 0" },
];

/**
 * The half of a 功能套件 already aimed, waiting for its partner's cell.
 *
 * Nothing has reached the model while this is set: the two halves go down in
 * one transaction, so Esc costs nothing and the undo stack never sees half a
 * 传送门.
 */
// 中文：功能套件的前半部分：已选物品与格子，等待配对物的点击。
export interface PendingPair {
  /** The item the user picked, e.g. 传送门 (112). */
  itemId: number;
  /** Its `ConnectItemID`, e.g. the exit (113). Never a menu item itself. */
  partnerItemId: number;
  cell: Cell;
  rotationIndex: number;
  color: [number, number, number] | null;
}

/** A 连接 in progress: one main and the children picked for it, in order. */
// 中文：进行中的连接会话：主物品、允许的子物品与已选子项顺序。
export interface ConnectSession {
  main: number;
  /** The ItemID the main accepts, from its Blueprint's `ChildItemID`. */
  childItemId: number;
  children: number[];
}

/** How a region fill treats the cells it covers. */
// 中文：区域填充方式：实心、空心（仅边界）或只填空格。
export const FILL_MODES: readonly { id: FillMode; label: string; hint: string }[] = [
  { id: "solid", label: "实心", hint: "框里每一格都放上方块" },
  { id: "shell", label: "空心", hint: "只放边界：平面留下边框，立体留下外壳" },
  { id: "gaps", label: "只填空格", hint: "跳过已经有方块的格子，不覆盖原有内容" },
];

/** What the pointer is currently over, in the terms the tools care about. */
// 中文：指针悬停信息：目标格、命中角色、是否贴外表以及固定轴。
export interface HoverState {
  /** The cell the armed tool would act on. */
  cell: Cell;
  /** The cell containing the actor under the pointer. */
  hitCell: Cell;
  /** The actor under the pointer, or null over empty space. */
  id: number | null;
  /** Whether `cell` came from a surface or from the build plane. */
  onSurface: boolean;
  /** The axis a surface brush keeps fixed. */
  planeAxis: 0 | 1 | 2;
}

// 中文：编辑器完整状态与操作接口；模型内容本身在可变的 EditorModel 中。
interface EditorState {
  /** Whether the viewport is in edit mode at all. */
  enabled: boolean;
  tool: EditTool;
  /** The item the place tool writes. */
  itemId: number;
  /** Linear dye quantised to bytes for the place and paint tools. */
  color: [number, number, number];
  /** Quarter turns for newly placed actors. */
  rotationIndex: number;
  /** The Z limit used by the horizontal empty-space working plane. */
  buildHeight: number;
  /** The X limit used by the vertical empty-space working plane. */
  buildX: number;
  /** How a region fill treats the cells it covers. */
  fillMode: FillMode;
  /** Independent settings prevent a broad placement brush becoming an eraser. */
  brushes: Record<BrushTool, BrushSettings>;
  /** Whether placement replaces occupied cells or writes only into gaps. */
  placeBrushPolicy: PlaceBrushPolicy;
  /** Which set of handles the transformer is showing. */
  transformMode: TransformMode;
  /**
   * Whether a dragged handle rounds to `transformSnap`.
   *
   * On by default, because a builder's blocks line up with each other far more
   * often than not, and a transformer that lands on 0.9873 by default would
   * cost a trip to the panel every time. Ctrl suspends it for the drag in hand,
   * which is the other half of the same bargain.
   */
  transformSnapping: boolean;
  /** The steps a dragged handle rounds to: scene metres, degrees, and a factor. */
  transformSnap: GizmoSnap;
  /** How many grid cells one directional movement key press travels. */
  transformMoveStep: number;
  /** Items picked recently, most recent first. */
  recentItemIds: number[];
  /** The open map's edit state, or null when nothing is open. */
  model: EditorModel | null;
  /** Mirrors `model.revision`; the model is mutable, so views watch this. */
  revision: number;
  /** Mirrors history-only changes that do not alter the rendered model. */
  historyRevision: number;
  /** Independent model clocks used to validate incremental render patches. */
  revisions: RevisionVector;
  /** Moves only when actor, selection, or link rendering may have changed. */
  renderToken: number;
  /** Changes only when a disk checkpoint moves; it must not rebuild the overlay. */
  checkpointRevision: number;
  /** A cooperative edit job owns the mutable model between frame-sized chunks. */
  editJobActive: boolean;
  hover: HoverState | null;
  /** The drag in progress, so the status bar can say how big it has got. */
  drag: EditDrag | null;
  /**
   * The region box standing in the viewport, or null when there is none.
   *
   * It outlives the drag that drew it: a box is three axes and a pointer on a
   * layer supplies two, so the third is given afterwards -- by a handle, the
   * wheel, Page Up, or a number typed into the panel. Nothing happens to the
   * map until a tool is pointed at it, which is what lets the same box be
   * filled, then painted, then copied.
   */
  regionBox: CellBox | null;
  /** Which of its faces the wheel and Page Up are driving. */
  regionFace: RegionFace | null;
  /**
   * The first half of a 功能套件, waiting for the click that places the second.
   *
   * Nothing has reached the model yet: the game asks for both halves before it
   * spawns either, and holding the first here means Esc costs nothing and the
   * undo stack never sees half a 传送门.
   */
  pendingPair: PendingPair | null;
  /**
   * The 连接 tool's chosen main, and what has been attached to it so far.
   *
   * The children are kept here as well as in the model because the order they
   * were picked in *is* the relationship for a 小兵出生点, and re-deriving it
   * from the model would lose it the moment a group is rebuilt.
   */
  connecting: ConnectSession | null;

  beginSession(
    actorBuffer: ArrayBuffer,
    grid: MapGrid,
    links?: MapLinks,
    customParams?: ActorCustomParams[],
    paintableItemIds?: readonly number[] | null,
    transformModes?: ReadonlyMap<number, PersistentTransformMode> | null,
  ): EditorModel;
  /** Park the current model and publish another already-built editing session. */
  activateSession(model: EditorModel): void;
  endSession(): void;
  /** Run a mutation and republish, so every view re-reads exactly once. */
  mutate(run: (model: EditorModel) => unknown): void;
  /** Acquire exclusive model mutation ownership for a cooperative edit job. */
  beginEditJob(model: EditorModel): boolean;
  /** Publish one completed job chunk without releasing mutation ownership. */
  publishEditJob(model: EditorModel): boolean;
  /** Release job ownership and publish the history state created by endGroup(). */
  endEditJob(model: EditorModel): void;
  /** Consume all render patches accumulated for the current session. */
  takeRenderDelta(): RenderDelta | null;
  /** Publish a save checkpoint without replacing the live editing session. */
  markSaved(model: EditorModel, contentRevision: string): boolean;
  setEnabled(value: boolean): void;
  setTool(tool: EditTool): void;
  setItemId(itemId: number): void;
  setColor(color: [number, number, number]): void;
  setRotationIndex(index: number): void;
  rotatePlacement(quarterTurns: number): void;
  setBuildHeight(height: number): void;
  setBuildX(value: number): void;
  setFillMode(mode: FillMode): void;
  setBrush(tool: BrushTool, patch: Partial<BrushSettings>): void;
  setPlaceBrushPolicy(policy: PlaceBrushPolicy): void;
  setTransformMode(mode: TransformMode): void;
  setTransformSnapping(value: boolean): void;
  setTransformSnap(patch: Partial<GizmoSnap>): void;
  setTransformMoveStep(value: number): void;
  setHover(hover: HoverState | null): void;
  setDrag(drag: EditDrag | null): void;
  setRegionBox(box: CellBox | null, face?: RegionFace | null): void;
  /** Arm the second half of a kit, or put the pending one away. */
  setPendingPair(pending: PendingPair | null): void;
  setConnecting(session: ConnectSession | null): void;
}

// 中文：连续操作上限：最近使用物品保留的数量。
const RECENT_LIMIT = 12;

// 中文：编辑器设置的本地存储键，升级存储版本时需同步修改。
export const EDITOR_STORAGE_KEY = "map-engine.editor.v1";

function defaultBrushes(): Record<BrushTool, BrushSettings> {
  return {
    place: defaultBrushSettings("place"),
    paint: defaultBrushSettings("paint"),
    erase: defaultBrushSettings("erase"),
  };
}

function withRecent(recent: number[], itemId: number): number[] {
  return [itemId, ...recent.filter((id) => id !== itemId)].slice(0, RECENT_LIMIT);
}

function placeableItemId(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= 0 && value <= 0xffff && value !== MOSA_SETTINGS_ITEM_ID
    ? value
    : DEFAULT_PAINT_ITEM_ID;
}

function placeableRecentItemIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((itemId): itemId is number => (
    typeof itemId === "number" && Number.isInteger(itemId)
      && itemId >= 0 && itemId <= 0xffff && itemId !== MOSA_SETTINGS_ITEM_ID
  )).slice(0, RECENT_LIMIT);
}

/**
 * The editor's own state.
 *
 * The map's contents live in `EditorModel`, which is deliberately mutable: a
 * placement touches one entry of a map that may hold a hundred thousand, and
 * copying that on every click to satisfy an immutable store would make the
 * editor slower the bigger the map. What the store publishes instead is a
 * revision number, so React re-renders exactly when something changed and the
 * renderer can diff against what it last drew.
 *
 * Only the tool settings persist. A session belongs to an open file and is
 * rebuilt whenever one is compiled.
 */
// 中文：编辑器状态仓库；只持久化工具设置，会话随打开的文件重建。
export const useEditorStore = create<EditorState>()(
  persist(
    (set, get) => {
      let pendingRenderDelta: RenderDelta | null = null;
      let activeEditJobModel: EditorModel | null = null;
      // 中文：合并模型产生的增量渲染补丁，返回值表示画面是否真的变了。
      const collectModelDelta = (model: EditorModel): boolean => {
        const delta = model.drainDelta();
        if (!delta) return false;
        const resetWasPending = pendingRenderDelta?.requiresReset ?? false;
        pendingRenderDelta = mergeRenderDeltas(pendingRenderDelta, delta);
        return hasRenderChanges(delta)
          || (!resetWasPending && pendingRenderDelta.requiresReset);
      };

      return ({
      enabled: false,
      tool: "select",
      itemId: DEFAULT_PAINT_ITEM_ID,
      color: [...DEFAULT_DYE_COLOR],
      rotationIndex: 0,
      buildHeight: 0,
      buildX: 0,
      fillMode: "solid",
      brushes: defaultBrushes(),
      placeBrushPolicy: DEFAULT_PLACE_BRUSH_POLICY,
      transformMode: "translate",
      transformSnapping: true,
      transformSnap: { ...DEFAULT_SNAP },
      transformMoveStep: DEFAULT_MOVE_STEP,
      recentItemIds: [],
      model: null,
      revision: 0,
      historyRevision: 0,
      revisions: { actors: 0, selection: 0, links: 0, header: 0 },
      renderToken: 0,
      checkpointRevision: 0,
      editJobActive: false,
      hover: null,
      drag: null,
      regionBox: null,
      regionFace: null,
      pendingPair: null,
      connecting: null,

      // 中文：由已编译的演员数据开启一次新的编辑会话。
      beginSession: (actorBuffer, grid, links, customParams, paintableItemIds, transformModes) => {
        activeEditJobModel = null;
        pendingRenderDelta = null;
        const model = new EditorModel(actorBuffer, grid, links, customParams, paintableItemIds, transformModes);
        set({
          model,
          revision: 0,
          historyRevision: model.historyRevision,
          revisions: model.revisions,
          renderToken: 0,
          checkpointRevision: 0,
          editJobActive: false,
          hover: null,
          drag: null,
          regionBox: null,
          regionFace: null,
          pendingPair: null,
          connecting: null,
        });
        return model;
      },
      // 中文：切换到已构建好的会话，并丢弃其旧的增量补丁。
      activateSession: (model) => {
        activeEditJobModel = null;
        pendingRenderDelta = null;
        // The renderer will establish the activated model from a full snapshot.
        // Discard any seed/parked delta so the first real edit can stay
        // contiguous with that snapshot instead of forcing another reset.
        model.drainDelta();
        set({
          model,
          revision: model.revision,
          historyRevision: model.historyRevision,
          revisions: model.revisions,
          renderToken: 0,
          checkpointRevision: 0,
          editJobActive: false,
          hover: null,
          drag: null,
          regionBox: model.regionSelection?.box ?? null,
          regionFace: model.regionSelection?.face ?? null,
          pendingPair: null,
          connecting: null,
        });
      },
      // 中文：结束会话并清空所有编辑相关的临时状态。
      endSession: () => {
        activeEditJobModel = null;
        pendingRenderDelta = null;
        set({
          enabled: false,
          model: null,
          revision: 0,
          historyRevision: 0,
          revisions: { actors: 0, selection: 0, links: 0, header: 0 },
          renderToken: 0,
          checkpointRevision: 0,
          editJobActive: false,
          hover: null,
          drag: null,
          regionBox: null,
          regionFace: null,
          pendingPair: null,
          connecting: null,
        });
      },
      // 中文：执行一次修改后发布版本号；无实际变化时不重渲染。
      mutate: (run) => {
        const model = get().model;
        if (!model || activeEditJobModel !== null) return;
        run(model);
        const renderChanged = collectModelDelta(model);
        const state = get();
        const region = model.regionSelection;
        // The model's own counter, not an increment of ours: an operation that
        // changed nothing leaves it alone. Region selection is owned by the
        // model as well, so history traversal republishes the same snapshot.
        if (model.revision !== state.revision || model.historyRevision !== state.historyRevision) {
          set({
            revision: model.revision,
            historyRevision: model.historyRevision,
            revisions: model.revisions,
            ...(renderChanged ? { renderToken: state.renderToken + 1 } : {}),
            regionBox: region?.box ?? null,
            regionFace: region?.face ?? null,
          });
        }
      },
      // 中文：取得模型独占权，供分帧协作式编辑任务使用。
      beginEditJob: (model) => {
        if (activeEditJobModel !== null || get().model !== model) return false;
        activeEditJobModel = model;
        set({ editJobActive: true });
        return true;
      },
      // 中文：发布任务当前分块的结果，但不释放独占权。
      publishEditJob: (model) => {
        if (activeEditJobModel !== model || get().model !== model) return false;
        const renderChanged = collectModelDelta(model);
        const state = get();
        const region = model.regionSelection;
        if (model.revision !== state.revision) {
          set({
            revision: model.revision,
            revisions: model.revisions,
            ...(renderChanged ? { renderToken: state.renderToken + 1 } : {}),
            regionBox: region?.box ?? null,
            regionFace: region?.face ?? null,
          });
        }
        return true;
      },
      // 中文：释放独占权并发布收尾后的历史状态。
      endEditJob: (model) => {
        if (activeEditJobModel !== model) return;
        activeEditJobModel = null;
        if (get().model !== model) return;
        const renderChanged = collectModelDelta(model);
        const state = get();
        const region = model.regionSelection;
        set({
          editJobActive: false,
          revision: model.revision,
          historyRevision: model.historyRevision,
          revisions: model.revisions,
          ...(renderChanged ? { renderToken: state.renderToken + 1 } : {}),
          regionBox: region?.box ?? null,
          regionFace: region?.face ?? null,
        });
      },
      // 中文：取走并清空累积的渲染补丁，供渲染器消费一次。
      takeRenderDelta: () => {
        const delta = pendingRenderDelta;
        pendingRenderDelta = null;
        return delta;
      },
      // 中文：记录保存检查点，不替换正在编辑的会话。
      markSaved: (model, contentRevision) => {
        if (get().model !== model || activeEditJobModel !== null) return false;
        if (model.markSaved(contentRevision)) {
          set((state) => ({ checkpointRevision: state.checkpointRevision + 1 }));
        }
        return true;
      },
      // 中文：开关编辑模式；退出时同步清除选区与悬停状态。
      setEnabled: (enabled) => {
        const model = get().model;
        if (activeEditJobModel !== null) return;
        // A selection belongs to edit mode. Clearing it here makes every mode
        // switch (toolbar, panel, or Ctrl+E) synchronous and leaves no edit
        // outline waiting to reappear after the mode has been left.
        let renderChanged = false;
        if (!enabled && model && (model.selectionSize > 0 || model.regionSelection !== null)) {
          model.clearSelection();
          renderChanged = collectModelDelta(model);
        }
        set((state) => enabled
          ? { enabled }
          : {
            enabled,
            revision: model?.revision ?? state.revision,
            historyRevision: model?.historyRevision ?? state.historyRevision,
            revisions: model?.revisions ?? state.revisions,
            ...(renderChanged ? { renderToken: state.renderToken + 1 } : {}),
            hover: null,
            drag: null,
            regionBox: null,
            regionFace: null,
            pendingPair: null,
            connecting: null,
          });
      },
      setTool: (tool) => set({ tool, pendingPair: null, connecting: null }),
      setItemId: (itemId) => set((state) => {
        const nextItemId = placeableItemId(itemId);
        return { itemId: nextItemId, recentItemIds: withRecent(state.recentItemIds, nextItemId) };
      }),
      setColor: (color) => set({ color: linearRgb(color) }),
      setRotationIndex: (rotationIndex) => set({ rotationIndex: ((rotationIndex % 4) + 4) % 4 }),
      rotatePlacement: (quarterTurns) => set((state) => ({ rotationIndex: ((state.rotationIndex + quarterTurns) % 4 + 4) % 4 })),
      setBuildHeight: (buildHeight) => set({ buildHeight: normalizeBuildPlaneValue(buildHeight) }),
      setBuildX: (buildX) => set({ buildX: normalizeBuildPlaneValue(buildX) }),
      setFillMode: (fillMode) => set({ fillMode }),
      setBrush: (tool, patch) => set((state) => ({
        brushes: {
          ...state.brushes,
          [tool]: transitionBrushSettings(state.brushes[tool], patch),
        },
      })),
      setPlaceBrushPolicy: (placeBrushPolicy) => set({
        placeBrushPolicy: normalizePlaceBrushPolicy(placeBrushPolicy),
      }),
      setTransformMode: (transformMode) => set({ transformMode }),
      setTransformSnapping: (transformSnapping) => set({ transformSnapping }),
      // Rebuilt over the defaults rather than patched into what was stored, so
      // a record persisted before an axis existed still answers for that axis.
      setTransformSnap: (patch) => set((state) => ({
        transformSnap: { ...DEFAULT_SNAP, ...state.transformSnap, ...patch },
      })),
      setTransformMoveStep: (transformMoveStep) => set({
        transformMoveStep: normalizeMoveStep(transformMoveStep),
      }),
      setHover: (hover) => set({ hover }),
      setDrag: (drag) => set({ drag }),
      /**
       * Stand a box in the viewport, or take it away.
       *
       * The armed face is kept when a caller has nothing to say about it -- the
       * panel's number fields change the box without moving the hand that is on
       * the wheel -- but it is dropped along with the box itself, since a face
       * of nothing is not a face.
       */
      setPendingPair: (pendingPair) => set({ pendingPair }),
      setConnecting: (connecting) => set({ connecting }),
      // 中文：设置视口中的区域盒及其当前拖动的面，并同步给模型。
      setRegionBox: (regionBox, face) => {
        const model = get().model;
        if (activeEditJobModel !== null) return;
        const state = get();
        const regionFace = regionBox === null ? null : face === undefined ? state.regionFace : face;
        if (!model) {
          set({ regionBox, regionFace });
          return;
        }
        model.setRegionSelection(regionBox === null ? null : { box: regionBox, face: regionFace });
        const renderChanged = collectModelDelta(model);
        const region = model.regionSelection;
        set({
          revision: model.revision,
          historyRevision: model.historyRevision,
          revisions: model.revisions,
          ...(renderChanged ? { renderToken: state.renderToken + 1 } : {}),
          regionBox: region?.box ?? null,
          regionFace: region?.face ?? null,
        });
      },
      });
    },
    {
      name: EDITOR_STORAGE_KEY,
      version: 2,
      // 中文：只持久化工具偏好，渲染相关的会话字段永不出盘。
      partialize: (state) => ({
        tool: state.tool,
        itemId: state.itemId,
        color: state.color,
        rotationIndex: state.rotationIndex,
        buildHeight: state.buildHeight,
        buildX: state.buildX,
        fillMode: state.fillMode,
        brushes: state.brushes,
        placeBrushPolicy: state.placeBrushPolicy,
        transformMode: state.transformMode,
        transformSnapping: state.transformSnapping,
        transformSnap: state.transformSnap,
        transformMoveStep: state.transformMoveStep,
        recentItemIds: state.recentItemIds,
      }),
      // 中文：读回持久化设置时做范围校验，并强行重置所有会话状态。
      merge: (persisted, current) => {
        const saved = {
          ...((persisted as (Partial<typeof current> & { buildPlaneAxis?: unknown }) | null) ?? {}),
        };
        // Version 1 briefly persisted a mutually exclusive plane selector.
        // Both limiters are now live, so retaining that key would leave a
        // hidden state property that no longer has a meaning.
        delete saved.buildPlaneAxis;
        return {
          ...current,
          ...saved,
          color: isLinearRgb(saved.color) ? linearRgb(saved.color) : [...DEFAULT_DYE_COLOR],
          itemId: placeableItemId(saved.itemId),
          recentItemIds: placeableRecentItemIds(saved.recentItemIds),
          buildHeight: normalizeBuildPlaneValue(saved.buildHeight),
          buildX: normalizeBuildPlaneValue(saved.buildX),
          brushes: {
            place: normalizeBrushSettings(saved?.brushes?.place, "place"),
            paint: normalizeBrushSettings(saved?.brushes?.paint, "paint"),
            erase: normalizeBrushSettings(saved?.brushes?.erase, "erase"),
          },
          placeBrushPolicy: normalizePlaceBrushPolicy(saved?.placeBrushPolicy),
          transformSnap: { ...DEFAULT_SNAP, ...(saved?.transformSnap ?? {}) },
          transformMoveStep: normalizeMoveStep(saved?.transformMoveStep),
          // Session state is never durable, even if an old or hand-edited value
          // happens to contain fields outside `partialize`.
          model: null,
          enabled: false,
          revision: 0,
          historyRevision: 0,
          revisions: { actors: 0, selection: 0, links: 0, header: 0 },
          renderToken: 0,
          checkpointRevision: 0,
          editJobActive: false,
          hover: null,
          drag: null,
          regionBox: null,
          regionFace: null,
          pendingPair: null,
          connecting: null,
        };
      },
    },
  ),
);
