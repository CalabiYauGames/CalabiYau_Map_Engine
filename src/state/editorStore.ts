import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { MapGrid } from "../data/mapGrid";
import type { ActorCustomParams, MapLinks } from "../api/contracts";
import { DEFAULT_PAINT_ITEM_ID } from "../tools/imageMap/paintBlocks";
import type { Cell, CellBox } from "../editor/cells";
import { DEFAULT_DYE_COLOR } from "../editor/actors";
import type { EditDrag } from "../editor/drag";
import type { RegionFace } from "../editor/region";
import { DEFAULT_SNAP, type GizmoSnap, type TransformMode } from "../editor/gizmo";
import { EditorModel, type FillMode } from "../editor/model";

/**
 * What a click does.
 *
 * Five verbs rather than a modifier soup, because the cursor has to say which
 * one is armed before the click happens. Erasing and painting are their own
 * tools for the same reason they are in every tile editor: they are the two
 * operations a user repeats hundreds of times, and holding a chord for each is
 * what makes an editor tiring.
 *
 * The transformer is the odd one out and deliberately last: it does not change
 * what a click *creates*, it puts handles on what is already selected. It earns
 * a place beside the other four because it is the one mode in which a drag in
 * the viewport means "move this exactly", which is not a thing any of the other
 * four can be asked for.
 */
export type EditTool = "select" | "place" | "paint" | "erase" | "transform" | "connect";

export const EDIT_TOOLS: readonly { id: EditTool; label: string; key: string }[] = [
  { id: "select", label: "选择", key: "1" },
  { id: "place", label: "放置", key: "2" },
  { id: "paint", label: "涂装", key: "3" },
  { id: "erase", label: "删除", key: "4" },
  { id: "transform", label: "变换器", key: "5" },
  { id: "connect", label: "连接", key: "6" },
];

/** What the transformer's handles do, and the key that arms each. */
export const TRANSFORM_MODES: readonly { id: TransformMode; label: string; key: string; hint: string }[] = [
  { id: "translate", label: "移动", key: "W", hint: "沿轴或平面拖动，微调位置" },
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
export interface ConnectSession {
  main: number;
  /** The ItemID the main accepts, from its Blueprint's `ChildItemID`. */
  childItemId: number;
  children: number[];
}

/** How a region fill treats the cells it covers. */
export const FILL_MODES: readonly { id: FillMode; label: string; hint: string }[] = [
  { id: "solid", label: "实心", hint: "框里每一格都放上方块" },
  { id: "shell", label: "空心", hint: "只放六个面，内部留空——一次拉出一个房间" },
  { id: "gaps", label: "只填空格", hint: "跳过已经有方块的格子，不覆盖原有内容" },
];

/** What the pointer is currently over, in the terms the tools care about. */
export interface HoverState {
  /** The cell the armed tool would act on. */
  cell: Cell;
  /** The actor under the pointer, or null over empty space. */
  id: number | null;
  /** Whether `cell` came from a surface or from the build plane. */
  onSurface: boolean;
}

interface EditorState {
  /** Whether the viewport is in edit mode at all. */
  enabled: boolean;
  tool: EditTool;
  /** The item the place tool writes. */
  itemId: number;
  /** Dye bytes the place and paint tools write. */
  color: [number, number, number];
  /** Quarter turns for newly placed actors. */
  rotationIndex: number;
  /** Which layer a click lands on when it misses every surface. */
  buildHeight: number;
  /**
   * Whether a drag draws a box instead of stroking along one layer.
   *
   * A switch rather than a fifth tool, because it does not change what a click
   * *means* -- placing is still placing -- only how much of the map one gesture
   * covers. Holding Shift turns it on for a single drag without touching it.
   */
  region: boolean;
  /** How a region fill treats the cells it covers. */
  fillMode: FillMode;
  /** Which set of handles the transformer is showing. */
  transformMode: TransformMode;
  /**
   * Whether a dragged handle rounds to `transformSnap`.
   *
   * On by default, because a builder's blocks line up with each other far more
   * often than not, and a transformer that lands on 0.9873 by default would
   * cost a trip to the panel every time. Alt suspends it for the drag in hand,
   * which is the other half of the same bargain.
   */
  transformSnapping: boolean;
  /** The steps a dragged handle rounds to: scene metres, degrees, and a factor. */
  transformSnap: GizmoSnap;
  /** Items picked recently, most recent first. */
  recentItemIds: number[];
  /** The open map's edit state, or null when nothing is open. */
  model: EditorModel | null;
  /** Mirrors `model.revision`; the model is mutable, so views watch this. */
  revision: number;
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

  beginSession(actorBuffer: ArrayBuffer, grid: MapGrid, links?: MapLinks, customParams?: ActorCustomParams[]): EditorModel;
  endSession(): void;
  /** Run a mutation and republish, so every view re-reads exactly once. */
  mutate(run: (model: EditorModel) => unknown): void;
  setEnabled(value: boolean): void;
  setTool(tool: EditTool): void;
  setItemId(itemId: number): void;
  setColor(color: [number, number, number]): void;
  setRotationIndex(index: number): void;
  rotatePlacement(quarterTurns: number): void;
  setBuildHeight(height: number): void;
  setRegion(value: boolean): void;
  setFillMode(mode: FillMode): void;
  setTransformMode(mode: TransformMode): void;
  setTransformSnapping(value: boolean): void;
  setTransformSnap(patch: Partial<GizmoSnap>): void;
  setHover(hover: HoverState | null): void;
  setDrag(drag: EditDrag | null): void;
  setRegionBox(box: CellBox | null, face?: RegionFace | null): void;
  /** Arm the second half of a kit, or put the pending one away. */
  setPendingPair(pending: PendingPair | null): void;
  setConnecting(session: ConnectSession | null): void;
}

const RECENT_LIMIT = 12;

function withRecent(recent: number[], itemId: number): number[] {
  return [itemId, ...recent.filter((id) => id !== itemId)].slice(0, RECENT_LIMIT);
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
export const useEditorStore = create<EditorState>()(
  persist(
    (set, get) => ({
      enabled: false,
      tool: "select",
      itemId: DEFAULT_PAINT_ITEM_ID,
      color: [...DEFAULT_DYE_COLOR],
      rotationIndex: 0,
      buildHeight: 0,
      region: false,
      fillMode: "solid",
      transformMode: "translate",
      transformSnapping: true,
      transformSnap: { ...DEFAULT_SNAP },
      recentItemIds: [],
      model: null,
      revision: 0,
      hover: null,
      drag: null,
      regionBox: null,
      regionFace: null,
      pendingPair: null,
      connecting: null,

      beginSession: (actorBuffer, grid, links, customParams) => {
        const model = new EditorModel(actorBuffer, grid, links, customParams);
        set({ model, revision: 0, hover: null, drag: null, regionBox: null, regionFace: null, pendingPair: null, connecting: null });
        return model;
      },
      endSession: () => set({ model: null, revision: 0, hover: null, drag: null, regionBox: null, regionFace: null, pendingPair: null, connecting: null }),
      mutate: (run) => {
        const model = get().model;
        if (!model) return;
        run(model);
        const state = get();
        const selected = model.selectionSize > 0;
        // The model's own counter, not an increment of ours: an operation that
        // changed nothing leaves it alone. Actor selection and a region box are
        // two shapes of the same selection, so publishing one removes the other.
        if (model.revision !== state.revision || (selected && state.regionBox)) {
          set({
            revision: model.revision,
            ...(selected && state.regionBox ? { regionBox: null, regionFace: null } : {}),
          });
        }
      },
      setEnabled: (enabled) => {
        const model = get().model;
        // A selection belongs to edit mode. Clearing it here makes every mode
        // switch (toolbar, panel, or Ctrl+E) synchronous and leaves no edit
        // outline waiting to reappear after the mode has been left.
        if (!enabled && model?.selectionSize) model.clearSelection();
        set((state) => enabled
          ? { enabled }
          : {
            enabled,
            revision: model?.revision ?? state.revision,
            hover: null,
            drag: null,
            regionBox: null,
            regionFace: null,
            pendingPair: null,
            connecting: null,
          });
      },
      setTool: (tool) => set({ tool, pendingPair: null, connecting: null }),
      setItemId: (itemId) => set((state) => ({ itemId, recentItemIds: withRecent(state.recentItemIds, itemId) })),
      setColor: (color) => set({ color }),
      setRotationIndex: (rotationIndex) => set({ rotationIndex: ((rotationIndex % 4) + 4) % 4 }),
      rotatePlacement: (quarterTurns) => set((state) => ({ rotationIndex: ((state.rotationIndex + quarterTurns) % 4 + 4) % 4 })),
      setBuildHeight: (buildHeight) => set({ buildHeight: Math.max(0, Math.round(buildHeight)) }),
      setRegion: (region) => set({ region }),
      setFillMode: (fillMode) => set({ fillMode }),
      setTransformMode: (transformMode) => set({ transformMode }),
      setTransformSnapping: (transformSnapping) => set({ transformSnapping }),
      // Rebuilt over the defaults rather than patched into what was stored, so
      // a record persisted before an axis existed still answers for that axis.
      setTransformSnap: (patch) => set((state) => ({
        transformSnap: { ...DEFAULT_SNAP, ...state.transformSnap, ...patch },
      })),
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
      setRegionBox: (regionBox, face) => {
        const model = get().model;
        if (regionBox && model?.selectionSize) model.clearSelection();
        set((state) => ({
          revision: model?.revision ?? state.revision,
          regionBox,
          regionFace: regionBox === null ? null : face === undefined ? state.regionFace : face,
        }));
      },
    }),
    {
      name: "map-engine.editor.v1",
      version: 1,
      partialize: (state) => ({
        tool: state.tool,
        itemId: state.itemId,
        color: state.color,
        rotationIndex: state.rotationIndex,
        buildHeight: state.buildHeight,
        region: state.region,
        fillMode: state.fillMode,
        transformMode: state.transformMode,
        transformSnapping: state.transformSnapping,
        transformSnap: state.transformSnap,
        recentItemIds: state.recentItemIds,
      }),
    },
  ),
);
