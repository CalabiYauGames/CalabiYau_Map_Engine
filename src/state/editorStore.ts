import { create } from "zustand";
import { persist } from "zustand/middleware";
import type { MapGrid } from "../data/mapGrid";
import { DEFAULT_PAINT_ITEM_ID } from "../tools/imageMap/paintBlocks";
import type { Cell } from "../editor/cells";
import type { EditDrag } from "../editor/drag";
import { EditorModel, type FillMode } from "../editor/model";

/**
 * What a click does.
 *
 * Four verbs rather than a modifier soup, because the cursor has to say which
 * one is armed before the click happens. Erasing and painting are their own
 * tools for the same reason they are in every tile editor: they are the two
 * operations a user repeats hundreds of times, and holding a chord for each is
 * what makes an editor tiring.
 */
export type EditTool = "select" | "place" | "paint" | "erase";

export const EDIT_TOOLS: readonly { id: EditTool; label: string; key: string }[] = [
  { id: "select", label: "选择", key: "1" },
  { id: "place", label: "放置", key: "2" },
  { id: "paint", label: "涂装", key: "3" },
  { id: "erase", label: "删除", key: "4" },
];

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
  /** Items picked recently, most recent first. */
  recentItemIds: number[];
  /** The open map's edit state, or null when nothing is open. */
  model: EditorModel | null;
  /** Mirrors `model.revision`; the model is mutable, so views watch this. */
  revision: number;
  hover: HoverState | null;
  /** The drag in progress, so the status bar can say how big it has got. */
  drag: EditDrag | null;

  beginSession(actorBuffer: ArrayBuffer, grid: MapGrid): EditorModel;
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
  setHover(hover: HoverState | null): void;
  setDrag(drag: EditDrag | null): void;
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
      color: [255, 255, 255],
      rotationIndex: 0,
      buildHeight: 0,
      region: false,
      fillMode: "solid",
      recentItemIds: [],
      model: null,
      revision: 0,
      hover: null,
      drag: null,

      beginSession: (actorBuffer, grid) => {
        const model = new EditorModel(actorBuffer, grid);
        set({ model, revision: 0, hover: null, drag: null });
        return model;
      },
      endSession: () => set({ model: null, revision: 0, hover: null, drag: null }),
      mutate: (run) => {
        const model = get().model;
        if (!model) return;
        run(model);
        // The model's own counter, not an increment of ours: an operation that
        // changed nothing leaves it alone, and no view re-renders.
        if (model.revision !== get().revision) set({ revision: model.revision });
      },
      setEnabled: (enabled) => set(enabled ? { enabled } : { enabled, hover: null, drag: null }),
      setTool: (tool) => set({ tool }),
      setItemId: (itemId) => set((state) => ({ itemId, recentItemIds: withRecent(state.recentItemIds, itemId) })),
      setColor: (color) => set({ color }),
      setRotationIndex: (rotationIndex) => set({ rotationIndex: ((rotationIndex % 4) + 4) % 4 }),
      rotatePlacement: (quarterTurns) => set((state) => ({ rotationIndex: ((state.rotationIndex + quarterTurns) % 4 + 4) % 4 })),
      setBuildHeight: (buildHeight) => set({ buildHeight: Math.max(0, Math.round(buildHeight)) }),
      setRegion: (region) => set({ region }),
      setFillMode: (fillMode) => set({ fillMode }),
      setHover: (hover) => set({ hover }),
      setDrag: (drag) => set({ drag }),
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
        recentItemIds: state.recentItemIds,
      }),
    },
  ),
);
