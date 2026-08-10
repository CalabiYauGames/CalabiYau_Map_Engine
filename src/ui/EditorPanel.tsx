import { useRef } from "react";
import {
  ClipboardCopy,
  ClipboardPaste,
  ClipboardX,
  Eraser,
  MousePointer2,
  PaintBucket,
  Plus,
  Redo2,
  RotateCw,
  Save,
  SaveAll,
  Scissors,
  SquareDashed,
  Undo2,
  X,
} from "lucide-react";
import type { ItemCatalogEntry } from "../api/contracts";
import type { AssetLookup } from "../api/loadAssetMap";
import type { EditCounts, FillMode } from "../editor/model";
import type { Stamp } from "../editor/stamp";
import { EDIT_TOOLS, FILL_MODES, type EditTool } from "../state/editorStore";
import { PanelResizer } from "./PanelResizer";
import { ItemPalette } from "./editor/ItemPalette";
import { PaintPreview } from "./editor/PaintPreview";

const TOOL_ICONS: Record<EditTool, React.ReactNode> = {
  select: <MousePointer2 size={15} />,
  place: <Plus size={15} />,
  paint: <PaintBucket size={15} />,
  erase: <Eraser size={15} />,
};

export function hexOf(color: readonly number[]): string {
  return `#${color.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, "0")).join("")}`;
}

export function bytesOf(hex: string): [number, number, number] {
  const value = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!value) return [255, 255, 255];
  const packed = Number.parseInt(value[1], 16);
  return [(packed >> 16) & 0xff, (packed >> 8) & 0xff, packed & 0xff];
}

interface EditorPanelProps {
  width: number;
  busy: boolean;
  saving: boolean;
  hasScene: boolean;
  enabled: boolean;
  tool: EditTool;
  itemId: number;
  color: [number, number, number];
  rotationIndex: number;
  buildHeight: number;
  buildHeightMax: number;
  /** Whether a drag draws a box instead of stroking along one layer. */
  region: boolean;
  fillMode: FillMode;
  recentItemIds: number[];
  items: ItemCatalogEntry[] | null;
  assets: AssetLookup | null;
  counts: EditCounts | null;
  dirty: boolean;
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  /** Whether the open map came from a file this app can write back to. */
  canOverwrite: boolean;
  selectionCount: number;
  /** What is on the clipboard, which outlives the open map. */
  stamp: Stamp | null;
  /** Whether the stamp is following the pointer, waiting to be dropped. */
  pasting: boolean;
  onWidthChange(width: number): void;
  onToggleEnabled(): void;
  onTool(tool: EditTool): void;
  onItem(itemId: number): void;
  onColor(color: [number, number, number]): void;
  onRotation(index: number): void;
  onBuildHeight(height: number): void;
  onRegion(value: boolean): void;
  onFillMode(mode: FillMode): void;
  onCopy(): void;
  onCut(): void;
  onPaste(): void;
  onCancelPaste(): void;
  onRotatePaste(): void;
  onClearClipboard(): void;
  onUndo(): void;
  onRedo(): void;
  onSave(): void;
  onSaveAs(): void;
}

/**
 * The editor column.
 *
 * A third sibling of the workspace and the tools, for the same reason those two
 * are siblings: it answers "what am I building with", which is a question with
 * its own lifetime. What is being built *right now* -- the selection -- belongs
 * to the inspector on the other side, where the viewer already puts per-actor
 * facts.
 *
 * Editing is a mode rather than an always-on capability, because the same left
 * click means "look at this" in the viewer and "delete this" under the eraser.
 * The switch is the first thing in the panel and the panel says what is armed
 * at all times.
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
      : <div className="editor-body">
        <section className="workspace-section">
          <h3>工具</h3>
          <div className="editor-tools" role="group" aria-label="编辑工具">
            {EDIT_TOOLS.map((tool) => <button
              key={tool.id}
              type="button"
              className={`editor-tool${props.tool === tool.id ? " is-active" : ""}`}
              disabled={!props.enabled}
              aria-pressed={props.tool === tool.id}
              title={`${tool.label}（${tool.key}）`}
              onClick={() => props.onTool(tool.id)}
            >
              {TOOL_ICONS[tool.id]}
              <span>{tool.label}</span>
              <kbd>{tool.key}</kbd>
            </button>)}
          </div>
          <div className="editor-tools editor-tools--modes" role="group" aria-label="拖拽方式">
            <button
              type="button"
              className={`editor-tool${props.region ? " is-active" : ""}`}
              disabled={!props.enabled}
              aria-pressed={props.region}
              title="区域模式（B）：拖拽拉出一个方框，松手后整块生效。按住 Shift 可临时用一次"
              onClick={() => props.onRegion(!props.region)}
            >
              <SquareDashed size={15} />
              <span>区域</span>
              <kbd>B</kbd>
            </button>
          </div>
          <p className="editor-note">
            {props.tool === "select"
              ? "拖拽空白处框选，拖拽已选中的方块可整体移动；拖拽中 PageUp/PageDown 升降终点。"
              : props.region
                ? "拖拽拉出方框，松手后整块生效；拖拽中 PageUp/PageDown 升降终点，可框出悬空的立体区域。"
                : "拖拽沿起点所在的那一层连续操作；按住 Shift 临时改为框选区域。"}
          </p>
        </section>

        <section className="workspace-section">
          <h3>参数</h3>
          <div className="editor-fields">
            <div className="editor-field">
              <label htmlFor="editor-color">颜色</label>
              <div className="editor-field-control">
                <input
                  id="editor-color"
                  className="setting-color"
                  type="color"
                  value={hexOf(props.color)}
                  disabled={!props.enabled}
                  onChange={(event) => props.onColor(bytesOf(event.target.value))}
                />
                <input
                  className="setting-number editor-hex"
                  type="text"
                  value={hexOf(props.color)}
                  spellCheck={false}
                  disabled={!props.enabled}
                  aria-label="颜色十六进制"
                  onChange={(event) => props.onColor(bytesOf(event.target.value))}
                />
                <PaintPreview itemId={props.itemId} color={props.color} />
              </div>
            </div>
            <div className="editor-field">
              <label id="editor-rotation-label">朝向</label>
              <div className="editor-field-control" role="group" aria-labelledby="editor-rotation-label">
                {[0, 1, 2, 3].map((index) => <button
                  key={index}
                  type="button"
                  className={`editor-quarter${props.rotationIndex === index ? " is-active" : ""}`}
                  disabled={!props.enabled}
                  aria-pressed={props.rotationIndex === index}
                  onClick={() => props.onRotation(index)}
                >{index * 90}°</button>)}
                <button
                  type="button"
                  className="icon-button"
                  title="旋转 90°（R）"
                  aria-label="旋转 90 度"
                  disabled={!props.enabled}
                  onClick={() => props.onRotation((props.rotationIndex + 1) % 4)}
                ><RotateCw size={14} /></button>
              </div>
            </div>
            <div className="editor-field">
              <label htmlFor="editor-height">建造层</label>
              <div className="editor-field-control">
                <input
                  id="editor-height"
                  type="range"
                  min={0}
                  max={Math.max(0, props.buildHeightMax - 1)}
                  step={1}
                  value={props.buildHeight}
                  disabled={!props.enabled}
                  onChange={(event) => props.onBuildHeight(Number(event.target.value))}
                />
                <span className="setting-value">{props.buildHeight}</span>
              </div>
            </div>
            {props.tool === "place" ? <div className="editor-field">
              <label htmlFor="editor-fill">区域填充</label>
              <div className="editor-field-control">
                <select
                  id="editor-fill"
                  className="setting-select"
                  value={props.fillMode}
                  disabled={!props.enabled}
                  title={FILL_MODES.find((mode) => mode.id === props.fillMode)?.hint}
                  onChange={(event) => props.onFillMode(event.target.value as FillMode)}
                >
                  {FILL_MODES.map((mode) => <option key={mode.id} value={mode.id}>{mode.label}</option>)}
                </select>
              </div>
            </div> : null}
          </div>
          <p className="editor-note">点到空白处时，方块落在这一层的平面上；点到方块时贴着它的那一面。</p>
        </section>

        <section className="workspace-section">
          <h3>剪贴板</h3>
          <div className="editor-actions">
            <button
              type="button"
              className="secondary-command"
              disabled={!props.enabled || props.selectionCount === 0}
              title="复制选中的方块（Ctrl+C）"
              onClick={props.onCopy}
            ><ClipboardCopy size={14} />复制</button>
            <button
              type="button"
              className="secondary-command"
              disabled={!props.enabled || props.selectionCount === 0}
              title="剪切选中的方块（Ctrl+X）"
              onClick={props.onCut}
            ><Scissors size={14} />剪切</button>
            <button
              type="button"
              className={`secondary-command${props.pasting ? " is-active" : ""}`}
              disabled={!props.enabled || props.stamp === null}
              aria-pressed={props.pasting}
              title="粘贴（Ctrl+V）：图章跟随光标，点击放下"
              onClick={props.onPaste}
            ><ClipboardPaste size={14} />粘贴</button>
          </div>
          {props.stamp
            ? <p className="editor-note">
              {props.stamp.label ? `${props.stamp.label} · ` : ""}
              {props.stamp.actors.length} 个 · {props.stamp.size.join(" × ")} 格
            </p>
            : <p className="editor-note">剪贴板是空的。选中方块后复制，换一张地图也能粘贴。</p>}
          {props.pasting ? <>
            <div className="editor-actions">
              <button
                type="button"
                className="secondary-command"
                title="旋转 90°（R）"
                onClick={props.onRotatePaste}
              ><RotateCw size={14} />旋转</button>
              <button
                type="button"
                className="secondary-command"
                title="结束粘贴（Esc）"
                onClick={props.onCancelPaste}
              ><X size={14} />结束</button>
            </div>
            <p className="editor-note is-dirty">移动光标定位，点击放下，可以连续盖多次。</p>
          </> : null}
          {props.stamp && !props.pasting ? <div className="editor-actions">
            <button
              type="button"
              className="secondary-command"
              title="清空剪贴板"
              onClick={props.onClearClipboard}
            ><ClipboardX size={14} />清空剪贴板</button>
          </div> : null}
        </section>

        <section className="workspace-section workspace-section--tree">
          <h3>物件</h3>
          <ItemPalette
            items={props.items}
            assets={props.assets}
            selectedItemId={props.itemId}
            recentItemIds={props.recentItemIds}
            onSelect={props.onItem}
          />
        </section>

        <section className="workspace-section editor-footer">
          <h3>更改</h3>
          <dl className="editor-counts">
            <div><dt>新增</dt><dd>{counts?.added ?? 0}</dd></div>
            <div><dt>删除</dt><dd>{counts?.removed ?? 0}</dd></div>
            <div><dt>修改</dt><dd>{counts?.modified ?? 0}</dd></div>
            <div><dt>合计</dt><dd>{counts?.total ?? 0}</dd></div>
          </dl>
          <div className="editor-actions">
            <button
              type="button"
              className="secondary-command"
              disabled={!props.canUndo || props.busy}
              title={props.undoLabel ? `撤销${props.undoLabel}（Ctrl+Z）` : "撤销（Ctrl+Z）"}
              onClick={props.onUndo}
            ><Undo2 size={14} />撤销</button>
            <button
              type="button"
              className="secondary-command"
              disabled={!props.canRedo || props.busy}
              title={props.redoLabel ? `重做${props.redoLabel}（Ctrl+Y）` : "重做（Ctrl+Y）"}
              onClick={props.onRedo}
            ><Redo2 size={14} />重做</button>
          </div>
          <div className="editor-actions">
            <button
              type="button"
              className="primary-command"
              disabled={!props.dirty || props.saving || !props.canOverwrite}
              title={props.canOverwrite ? "写回原文件（Ctrl+S）" : "该地图没有可写回的源文件，请用另存为"}
              onClick={props.onSave}
            ><Save size={14} />保存</button>
            <button
              type="button"
              className="secondary-command"
              disabled={props.saving}
              title="另存为新的 .data 文件"
              onClick={props.onSaveAs}
            ><SaveAll size={14} />另存为</button>
          </div>
          {props.dirty
            ? <p className="editor-note is-dirty">有未保存的更改。保存会重新写出整个文件，未改动的部分按原字节复制。</p>
            : <p className="editor-note">没有未保存的更改。</p>}
        </section>
      </div>}

    <PanelResizer panelRef={panelRef} width={props.width} onWidthChange={props.onWidthChange} />
  </aside>;
}
