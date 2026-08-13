import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ClipboardCopy, ClipboardPaste, ClipboardX, RotateCcw, RotateCw, Scissors, X } from "lucide-react";
import type { MapGrid } from "../../data/mapGrid";
import { DEFAULT_DYE_COLOR, isDefaultDyeColor } from "../../editor/actors";
import type { CellBox } from "../../editor/cells";
import { boxSize } from "../../editor/cells";
import type { FillMode } from "../../editor/model";
import type { RegionAction, RegionFace } from "../../editor/region";
import type { Stamp } from "../../editor/stamp";
import { FILL_MODES, type EditTool } from "../../state/editorStore";
import { bytesOf, hexOf } from "./hex";
import { PaintPreview } from "./PaintPreview";
import { RegionSection } from "./RegionSection";

interface EditMenuProps {
  /** Viewport coordinates of the click that opened it. */
  x: number;
  y: number;
  tool: EditTool;
  itemId: number;
  color: [number, number, number];
  rotationIndex: number;
  buildHeight: number;
  buildHeightMax: number;
  fillMode: FillMode;
  /** The region box standing in the viewport, or null when there is none. */
  regionBox: CellBox | null;
  /** Which of its faces the wheel and Page Up are driving. */
  regionFace: RegionFace | null;
  /** The open map's footprint, which the box is clamped to. */
  grid: MapGrid;
  selectionCount: number;
  /** What is on the clipboard, which outlives the open map. */
  stamp: Stamp | null;
  /** Whether the stamp is following the pointer, waiting to be dropped. */
  pasting: boolean;
  onColor(color: [number, number, number]): void;
  onRotation(index: number): void;
  onBuildHeight(height: number): void;
  onFillMode(mode: FillMode): void;
  onRegionBox(box: CellBox | null, face?: RegionFace | null): void;
  onRegionApply(action: RegionAction): void;
  onCopy(): void;
  onCut(): void;
  onPaste(): void;
  onCancelPaste(): void;
  onRotatePaste(): void;
  onClearClipboard(): void;
  onClose(): void;
}

/**
 * The editor's right-click panel.
 *
 * What a builder is doing lives in the viewport, and the questions that come up
 * mid-build -- what colour, which way round, what to do with this box, what is
 * on the clipboard -- used to be answered in a column on the far side of the
 * window. Asked where the hand already is, they cost nothing to reach and take
 * no room at all when nobody is asking.
 *
 * A panel rather than a list of verbs, because half of what it carries is not a
 * verb: a colour picker, four quarter turns and a layer slider are settings,
 * and a menu that closed on every click would make a colour take three trips.
 * So it stays up until it is dismissed -- Escape, a click outside, or anything
 * that could move the map out from under it -- and only 粘贴 closes it, since
 * that hands the pointer a stamp to drop.
 *
 * 选区 is here rather than always drawn because a box is not always standing;
 * the other two groups always have something to offer, which is why a right
 * click over empty ground still opens this.
 */
export function EditMenu(props: EditMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{ left: number; top: number }>({ left: props.x, top: props.y });
  const { onClose } = props;

  // Measured rather than guessed: the panel is as tall as the groups the state
  // allows, so a fixed offset would hang off the bottom for some clicks and not
  // for others. Same trick as the map tree's menu.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    setPlacement({
      left: Math.max(4, Math.min(props.x, window.innerWidth - width - 4)),
      top: Math.max(4, Math.min(props.y, window.innerHeight - height - 4)),
    });
  }, [props.x, props.y]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[data-shortcut-help="true"]')) return;
      // Stopped here so the editor's own Escape -- clear the box, drop the
      // selection -- does not also fire on the press that only meant "put this
      // panel away".
      event.stopPropagation();
      onClose();
    };
    // Deliberately not `blur`, which the map tree's menu does close on: the
    // colour picker and the fill dropdown are the browser's own windows, and
    // they take the page's focus with them while they are up.
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose]);

  return <div
    className="edit-menu"
    role="dialog"
    aria-label="编辑操作"
    ref={menuRef}
    style={{ left: placement.left, top: placement.top }}
  >
    {props.regionBox ? <section className="workspace-section">
      <h3>选区 <span className="edit-menu-count">{boxSize(props.regionBox).join(" × ")}</span></h3>
      <RegionSection
        enabled
        box={props.regionBox}
        face={props.regionFace}
        grid={props.grid}
        onBox={props.onRegionBox}
        onApply={props.onRegionApply}
      />
    </section> : null}

    <section className="workspace-section">
      <h3>剪贴板 {props.stamp ? <span className="edit-menu-count">{props.stamp.actors.length} 个</span> : null}</h3>
      <div className="editor-actions">
        <button
          type="button"
          className="secondary-command"
          disabled={props.selectionCount === 0}
          title="复制选中的方块（Ctrl+C）"
          onClick={props.onCopy}
        ><ClipboardCopy size={14} />复制</button>
        <button
          type="button"
          className="secondary-command"
          disabled={props.selectionCount === 0}
          title="剪切选中的方块（Ctrl+X）"
          onClick={props.onCut}
        ><Scissors size={14} />剪切</button>
        <button
          type="button"
          className={`secondary-command${props.pasting ? " is-active" : ""}`}
          disabled={props.stamp === null}
          aria-pressed={props.pasting}
          title="粘贴（Ctrl+V）：图章跟随光标，点击放下"
          onClick={() => { onClose(); props.onPaste(); }}
        ><ClipboardPaste size={14} />粘贴</button>
      </div>
      {props.pasting ? <div className="editor-actions">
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
      </div> : null}
      {props.stamp
        ? <p className="editor-note">
          {props.stamp.label ? `${props.stamp.label} · ` : ""}
          {props.stamp.size.join(" × ")} 格
        </p>
        : <p className="editor-note">剪贴板是空的。选中方块后复制，换一张地图也能粘贴。</p>}
      {props.stamp && !props.pasting ? <div className="editor-actions">
        <button
          type="button"
          className="secondary-command"
          title="清空剪贴板"
          onClick={props.onClearClipboard}
        ><ClipboardX size={14} />清空剪贴板</button>
      </div> : null}
    </section>

    <section className="workspace-section">
      <h3>参数</h3>
      <div className="editor-fields">
        <div className="editor-field">
          <label htmlFor="edit-menu-color">颜色</label>
          <div className="editor-field-control">
            <input
              id="edit-menu-color"
              className="setting-color"
              type="color"
              value={hexOf(props.color)}
              onChange={(event) => props.onColor(bytesOf(event.target.value))}
            />
            <input
              className="setting-number editor-hex"
              type="text"
              value={hexOf(props.color)}
              spellCheck={false}
              aria-label="颜色十六进制"
              onChange={(event) => props.onColor(bytesOf(event.target.value))}
            />
            <button
              type="button"
              className="icon-button"
              disabled={isDefaultDyeColor(props.color)}
              title="恢复默认方块颜色"
              aria-label="恢复放置物品的默认颜色"
              onClick={() => props.onColor([...DEFAULT_DYE_COLOR])}
            ><RotateCcw size={14} /></button>
            <PaintPreview itemId={props.itemId} color={props.color} />
          </div>
        </div>
        <div className="editor-field">
          <label id="edit-menu-rotation-label">朝向</label>
          <div className="editor-field-control" role="group" aria-labelledby="edit-menu-rotation-label">
            {[0, 1, 2, 3].map((index) => <button
              key={index}
              type="button"
              className={`editor-quarter${props.rotationIndex === index ? " is-active" : ""}`}
              aria-pressed={props.rotationIndex === index}
              onClick={() => props.onRotation(index)}
            >{index * 90}°</button>)}
            <button
              type="button"
              className="icon-button"
              title="旋转 90°（R）"
              aria-label="旋转 90 度"
              onClick={() => props.onRotation((props.rotationIndex + 1) % 4)}
            ><RotateCw size={14} /></button>
          </div>
        </div>
        <div className="editor-field">
          <label htmlFor="edit-menu-height">建造层</label>
          <div className="editor-field-control">
            <input
              id="edit-menu-height"
              type="range"
              min={0}
              max={Math.max(0, props.buildHeightMax - 1)}
              step={1}
              value={props.buildHeight}
              onChange={(event) => props.onBuildHeight(Number(event.target.value))}
            />
            <span className="setting-value">{props.buildHeight}</span>
          </div>
        </div>
        {props.tool === "place" ? <div className="editor-field">
          <label htmlFor="edit-menu-fill">区域填充</label>
          <div className="editor-field-control">
            <select
              id="edit-menu-fill"
              className="setting-select"
              value={props.fillMode}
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
  </div>;
}
