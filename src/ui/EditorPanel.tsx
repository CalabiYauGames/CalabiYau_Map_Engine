// 中文：世界编辑器侧栏：将场景结构、Prefab 库与摆放目录合为一个工作面。
import { useRef } from "react";
import type { ItemCatalogEntry } from "../api/contracts";
import type { AssetLookup } from "../api/loadAssetMap";
import type { IconLibrary } from "../api/loadIconLibrary";
import type { EditTool } from "../state/editorStore";
import { PanelResizer } from "./PanelResizer";
import { ItemPalette } from "./editor/ItemPalette";
import {
  EMPTY_PROJECT_PREVIEW,
  ProjectPreviews,
  type ProjectPreviewCommands,
  type ProjectPreviewModel,
} from "./project/ProjectPreviews";
import {
  EMPTY_CURRENT_MAP_STRUCTURE,
  type CurrentMapStructureModel,
  type CurrentMapStructureSelectionTarget,
} from "./workspace/currentMapStructureModel";

export interface EditorPanelProps {
  // 中文：侧栏宽度、忙碌状态与编辑器当前选中的工具/物件。
  width: number;
  busy: boolean;
  hasScene: boolean;
  enabled: boolean;
  tool: EditTool;
  itemId: number;
  recentItemIds: number[];
  items: ItemCatalogEntry[] | null;
  assets: AssetLookup | null;
  icons: IconLibrary | null;
  mapStructure?: CurrentMapStructureModel;
  projectPreview?: ProjectPreviewModel;
  projectCommands?: ProjectPreviewCommands;
  activePrefabPlacementId?: string;
  onWidthChange(width: number): void;
  onToggleEnabled(): void;
  onItem(itemId: number): void;
  onOpenDialog?(): void;
  onSelectMapEntity?(target: CurrentMapStructureSelectionTarget): void;
}

/**
 * The editor column: scene structure, prefab library and placement catalog in
 * one tabbed authoring surface.
 *
 * Everything that answers "how" now lives where the building happens -- the
 * tools in the top bar, the selection gestures in the viewport, and the
 * colour, facing, layer, box and clipboard in the right-click panel.
 * Objects, Prefabs and the scene tree live beside the placement catalog because
 * they are all parts of one editing workflow. The workspace panel remains a
 * file browser rather than duplicating the active map's authoring controls.
 *
 * Editing is a mode rather than an always-on capability, because the same left
 * click means "look at this" in the viewer and "delete this" under the eraser.
 * The top toolbar is the single mode switch; this panel only exposes the
 * current editing context and therefore cannot become a second, conflicting
 * entry point.
 *
 * History lives in the global status bar so the palette can use the full
 * height of this column while save, undo and redo stay in the top toolbar.
 */
export function EditorPanel(props: EditorPanelProps) {
  const panelRef = useRef<HTMLElement>(null);

  return <aside className="workspace-panel" style={{ width: props.width }} ref={panelRef} aria-label="世界编辑器">
    {!props.hasScene
      ? <section className="workspace-section editor-empty-section">
        <h3>世界编辑器</h3>
        <div className="workspace-empty"><p>先打开一张地图，或用工具生成一张，然后在这里编辑它。</p></div>
      </section>
      : <div className="editor-body">
        <ProjectPreviews
          model={props.projectPreview ?? EMPTY_PROJECT_PREVIEW}
          commands={props.projectCommands}
          activePrefabPlacementId={props.activePrefabPlacementId}
          mapStructure={props.mapStructure ?? EMPTY_CURRENT_MAP_STRUCTURE}
          icons={props.icons}
          busy={props.busy}
          editing={props.enabled}
          activeTool={props.tool}
          placement={<ItemPalette
            items={props.items}
            assets={props.assets}
            icons={props.icons}
            selectedItemId={props.itemId}
            recentItemIds={props.recentItemIds}
            onSelect={props.onItem}
          />}
          onOpenDialog={props.onOpenDialog}
          onSelectMapEntity={props.onSelectMapEntity}
        />
      </div>}

    <PanelResizer panelRef={panelRef} width={props.width} onWidthChange={props.onWidthChange} />
  </aside>;
}
