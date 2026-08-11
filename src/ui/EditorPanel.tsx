import { useRef } from "react";
import { Save, SaveAll } from "lucide-react";
import type { ItemCatalogEntry } from "../api/contracts";
import type { AssetLookup } from "../api/loadAssetMap";
import type { IconLibrary } from "../api/loadIconLibrary";
import type { EditCounts } from "../editor/model";
import { PanelResizer } from "./PanelResizer";
import { ItemPalette } from "./editor/ItemPalette";

interface EditorPanelProps {
  width: number;
  busy: boolean;
  saving: boolean;
  hasScene: boolean;
  enabled: boolean;
  itemId: number;
  recentItemIds: number[];
  items: ItemCatalogEntry[] | null;
  assets: AssetLookup | null;
  icons: IconLibrary | null;
  counts: EditCounts | null;
  /** Anything the file does not have yet: staged edits, or a generated preview. */
  dirty: boolean;
  /**
   * Whether what is unsaved is a generator's output rather than staged edits.
   *
   * None of it moves the three counts -- the blocks are already inside the bytes
   * the viewer was built from -- so the row below would read as nothing at all
   * without a line of its own saying what is waiting to be written.
   */
  generatedUnsaved: boolean;
  /** Whether the open map came from a file this app can write back to. */
  canOverwrite: boolean;
  onWidthChange(width: number): void;
  onToggleEnabled(): void;
  onItem(itemId: number): void;
  onSave(): void;
  onSaveAs(): void;
}

/**
 * The editor column: what to build with, and what to do with what was built.
 *
 * Everything that answers "how" now lives where the building happens -- the
 * tools in the top bar, the region switch over the viewport, and the colour,
 * the facing, the layer, the box and the clipboard in the right-click panel.
 * What is left here is the one question with no answer small enough to carry:
 * which of several thousand items is armed. A palette needs a list, a search
 * box and room to scroll, which is what a column is for and what a popup at the
 * cursor is not.
 *
 * Editing is a mode rather than an always-on capability, because the same left
 * click means "look at this" in the viewer and "delete this" under the eraser.
 * The switch is the first thing in the panel, next to its heading.
 *
 * 更改 does not scroll -- it is the one row worth having in view at every moment
 * of a build, so it sits outside the palette as the column's footer. The undo
 * pair it used to carry lives in the top toolbar alone: two copies of one
 * command with two different disabled rules is worse than one copy that is
 * always in the same place.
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

        <footer className="editor-footer">
          <dl className={`editor-counts${props.dirty ? " is-dirty" : ""}`}>
            <div><dt>新增</dt><dd>{counts?.added ?? 0}</dd></div>
            <div><dt>删除</dt><dd>{counts?.removed ?? 0}</dd></div>
            <div><dt>修改</dt><dd>{counts?.modified ?? 0}</dd></div>
          </dl>
          <div className="editor-actions">
            <button
              type="button"
              className="primary-command"
              disabled={!props.dirty || props.saving || props.busy || !props.canOverwrite}
              title={props.canOverwrite ? "写回原文件（Ctrl+S）" : "该地图没有可写回的源文件，请用另存为"}
              onClick={props.onSave}
            ><Save size={14} />保存</button>
            <button
              type="button"
              className="secondary-command"
              disabled={props.saving || props.busy}
              title="另存为新的 .data 文件"
              onClick={props.onSaveAs}
            ><SaveAll size={14} />另存为</button>
          </div>
          {props.generatedUnsaved
            ? <p className="editor-note is-dirty">{props.canOverwrite
              ? "生成的方块还没有写入文件。保存会把它们连同整张地图写回原文件。"
              : "生成的方块还没有写入任何文件，这张地图也没有可写回的源文件——请用「另存为」。"}</p>
            : props.dirty
              ? <p className="editor-note is-dirty">有未保存的更改。保存会重新写出整个文件，未改动的部分按原字节复制。</p>
              : <p className="editor-note">没有未保存的更改。</p>}
        </footer>
      </>}

    <PanelResizer panelRef={panelRef} width={props.width} onWidthChange={props.onWidthChange} />
  </aside>;
}
