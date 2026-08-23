import { useRef } from "react";
import type { ItemCatalogEntry } from "../api/contracts";
import type { AssetLookup } from "../api/loadAssetMap";
import type { IconLibrary } from "../api/loadIconLibrary";
import type { EditCounts, EditorHistoryTimelineEntry } from "../editor/model";
import { PanelResizer } from "./PanelResizer";
import { HistoryPanel } from "./editor/HistoryPanel";
import { ItemPalette } from "./editor/ItemPalette";

export interface EditorPanelProps {
  width: number;
  busy: boolean;
  hasScene: boolean;
  enabled: boolean;
  itemId: number;
  recentItemIds: number[];
  items: ItemCatalogEntry[] | null;
  assets: AssetLookup | null;
  icons: IconLibrary | null;
  counts: EditCounts | null;
  historyTimeline: readonly EditorHistoryTimelineEntry[];
  historyCursor: number;
  historyDisabled: boolean;
  onWidthChange(width: number): void;
  onToggleEnabled(): void;
  onItem(itemId: number): void;
  onHistoryJump(cursor: number): void;
}

/**
 * The editor column: what to build with, and what to do with what was built.
 *
 * Everything that answers "how" now lives where the building happens -- the
 * tools in the top bar, the selection gestures in the viewport, and the
 * colour, facing, layer, box and clipboard in the right-click panel.
 * What is left here is the one question with no answer small enough to carry:
 * which of several thousand items is armed. A palette needs a list, a search
 * box and room to scroll, which is what a column is for and what a popup at the
 * cursor is not.
 *
 * Editing is a mode rather than an always-on capability, because the same left
 * click means "look at this" in the viewer and "delete this" under the eraser.
 * The switch is the first thing in the panel, next to its heading.
 *
 * History does not scroll with the palette. It starts as the column's footer,
 * but its handle can lift it into the viewport while the top toolbar remains
 * the single home of save, undo and redo commands.
 */
export function EditorPanel(props: EditorPanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const { counts } = props;

  return <aside className="workspace-panel" style={{ width: props.width }} ref={panelRef} aria-label="编辑器">
    <header>
      <h2>编辑器</h2>
      <button
        type="button"
        className={`table-command${props.enabled ? " is-active" : ""}`}
        disabled={!props.hasScene}
        aria-pressed={props.enabled}
        onClick={props.onToggleEnabled}
      >{props.enabled ? "退出编辑" : "进入编辑"}</button>
    </header>

    {!props.hasScene
      ? <div className="workspace-empty"><p>先打开一张地图，或用工具生成一张，然后在这里编辑它。</p></div>
      : <>
        <section className="workspace-section workspace-section--tree">
          <h3>物件</h3>
          <ItemPalette
            items={props.items}
            assets={props.assets}
            icons={props.icons}
            selectedItemId={props.itemId}
            recentItemIds={props.recentItemIds}
            onSelect={props.onItem}
          />
        </section>

        <HistoryPanel
          dockRef={panelRef}
          timeline={props.historyTimeline}
          cursor={props.historyCursor}
          disabled={props.historyDisabled || props.busy}
          counts={counts}
          onJump={props.onHistoryJump}
        />
      </>}

    <PanelResizer panelRef={panelRef} width={props.width} onWidthChange={props.onWidthChange} />
  </aside>;
}
