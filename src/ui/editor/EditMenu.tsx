// 中文：视口右键面板：浏览时展示详情，编辑时提供颜色/朝向/选区/剪贴板等。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ClipboardCopy, ClipboardPaste, ClipboardX, RotateCcw, RotateCw, Scissors, X } from "lucide-react";
import type { MapGrid } from "../../data/mapGrid";
import { DEFAULT_DYE_COLOR, isDefaultDyeColor } from "../../editor/actors";
import { brushLimitsForGrid, type BrushSettings, type PlaceBrushPolicy } from "../../editor/brush";
import type { CellBox } from "../../editor/cells";
import { boxSize } from "../../editor/cells";
import type { FillMode } from "../../editor/model";
import type { RegionAction, RegionFace } from "../../editor/region";
import type { AirWallFaces } from "../../editor/airWall";
import type { Stamp } from "../../editor/stamp";
import type { BuildPlaneAxis } from "../../editor/buildPlane";
import { FILL_MODES, type EditTool } from "../../state/editorStore";
import { LinearColorInput } from "./LinearColorInput";
import { BrushSettingsSection } from "./BrushSettingsSection";
import { IntegerRangeInput } from "./IntegerRangeInput";
import { PaintPreview } from "./PaintPreview";
import { RegionSection } from "./RegionSection";
import { useInputInterfaceMode } from "../inputInterface";

interface MenuBaseProps {
  /** Viewport coordinates of the click that opened it. Unused when docked. */
  x?: number;
  y?: number;
  /**
   * Render inside the editor column instead of floating over the viewport.
   *
   * A docked panel belongs to the layout around it: it takes no focus, is not
   * clamped to the window, and an outside click does not put it away. Escape
   * still closes it, because that same press clears the selection which put it
   * there in the first place.
   */
  docked?: boolean;
  /** Details for the actor or editor selection under the pointer. */
  details?: React.ReactNode;
  onClose(): void;
}

interface ViewerMenuProps extends MenuBaseProps {
  editing: false;
}

interface EditorMenuProps extends MenuBaseProps {
  editing: true;
  tool: EditTool;
  itemId: number;
  color: [number, number, number];
  rotationIndex: number;
  buildX: number;
  buildZ: number;
  fillMode: FillMode;
  brushSettings: BrushSettings;
  placeBrushPolicy: PlaceBrushPolicy;
  /** Paired kit items have a two-click flow and cannot be stamped in bulk. */
  brushConstrained: boolean;
  /** The region box standing in the viewport, or null when there is none. */
  regionBox: CellBox | null;
  /** Which of its faces the wheel and Page Up are driving. */
  regionFace: RegionFace | null;
  /** The open map's footprint, which the box is clamped to. */
  grid: MapGrid;
  selectionCount: number;
  /** Hide block clipboard tools when the selected authoring entity owns its own commands. */
  showClipboard?: boolean;
  /** What is on the clipboard, which outlives the open map. */
  stamp: Stamp | null;
  /** Whether the stamp is following the pointer, waiting to be dropped. */
  pasting: boolean;
  onColor(color: [number, number, number]): void;
  onRotation(index: number): void;
  onBuildPlaneValue(axis: BuildPlaneAxis, value: number): void;
  onFillMode(mode: FillMode): void;
  onBrushSettings(patch: Partial<BrushSettings>): void;
  onPlaceBrushPolicy(policy: PlaceBrushPolicy): void;
  onRegionBox(box: CellBox | null, face?: RegionFace | null): void;
  onRegionApply(action: RegionAction): void;
  /**
   * Whether zero-thickness glass is being drawn. The 空气墙 block is offered
   * only then, and only with 放置 armed: the walls it builds are that glass.
   */
  zeroScaleGlassVisible?: boolean;
  airWallDisabled?: boolean;
  onAirWallPreview?(faces: AirWallFaces | null, refreshKey?: string): void;
  onAirWallConfirm?(faces: AirWallFaces): void;
  onCopy(): void;
  onCut(): void;
  onPaste(): void;
  onCancelPaste(): void;
  onRotatePaste(): void;
  onClearClipboard(): void;
}

type EditMenuProps = ViewerMenuProps | EditorMenuProps;

/**
 * The viewport's right-click panel.
 *
 * What a builder is doing lives in the viewport, and the questions that come up
 * mid-build -- what colour, which way round, what to do with this box, what is
 * on the clipboard -- used to be answered in a column on the far side of the
 * window. They now live in a column of their own on the editor's right: a
 * finished box or a selection fills it with editable values, without covering
 * the map or disturbing the workspace sidebar.
 *
 * A panel rather than a list of verbs, because half of what it carries is not a
 * verb: a colour picker, four quarter turns and a layer slider are settings,
 * and a menu that closed on every click would make a colour take three trips.
 * So it stays up until it is dismissed -- Escape, a click outside, or anything
 * that could move the map out from under it -- and only 粘贴 closes it, since
 * that hands the pointer a stamp to drop.
 *
 * Outside edit mode it is the selected actor's read-only details. While
 * editing, selection details sit above the original region, clipboard and
 * placement controls. A finished box therefore fills the column with the
 * editor controls even before anything in it was selected. Floating is kept as
 * the fallback when the panel is mounted without a home of its own.
 */
export function EditMenu(props: EditMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const docked = props.docked === true;
  const [placement, setPlacement] = useState<{ left: number; top: number }>({
    left: props.x ?? 0,
    top: props.y ?? 0,
  });
  const { onClose } = props;
  const inputMode = useInputInterfaceMode();

  // Measured rather than guessed: the panel is as tall as the groups the state
  // allows, so a fixed offset would hang off the bottom for some clicks and not
  // for others. Same trick as the map tree's menu. A docked panel is placed by
  // the editor column and needs none of this.
  // 中文：浮动面板按实际尺寸夹取位置；停靠模式由侧栏布局定位。
  useLayoutEffect(() => {
    if (docked) return;
    const menu = menuRef.current;
    if (!menu) return;
    const position = (): void => {
      const { width, height } = menu.getBoundingClientRect();
      const next = {
        left: Math.max(4, Math.min(props.x ?? 0, window.innerWidth - width - 4)),
        top: Math.max(4, Math.min(props.y ?? 0, window.innerHeight - height - 4)),
      };
      setPlacement((previous) => previous.left === next.left && previous.top === next.top ? previous : next);
    };
    position();
    menu.focus({ preventScroll: true });
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(position) : null;
    observer?.observe(menu);
    return () => observer?.disconnect();
  }, [docked, props.x, props.y]);

  useEffect(() => {
    if (docked) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onClose);
    };
  }, [docked, onClose]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[data-shortcut-help="true"]')) return;
      // The 原色选择 popover answers its own Escape: the press means "put the
      // picker away", not "drop the selection the panel is describing".
      if (event.target instanceof Element && event.target.closest('[data-color-popover="true"]')) return;
      // The editor's own Escape -- clear the box, drop the selection -- must
      // still reach it when the panel is docked; otherwise it would go on
      // describing a selection that is already gone. A floating panel stops
      // the press instead, because there the press only meant "put this away".
      // 中文：停靠时 Escape 同时交给编辑器取消选择；浮动时只关闭面板。
      if (!docked) event.stopPropagation();
      onClose();
    };
    // Deliberately not `blur`, which the map tree's menu does close on: the
    // colour picker and the fill dropdown are the browser's own windows, and
    // they take the page's focus with them while they are up.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [docked, onClose]);

  return <div
    className={docked ? "edit-menu edit-menu--docked" : "edit-menu"}
    role={docked ? "region" : "dialog"}
    aria-label={props.editing ? "选中内容与编辑操作" : "Actor 检查详情"}
    ref={menuRef}
    tabIndex={docked ? undefined : -1}
    style={docked ? undefined : { left: placement.left, top: placement.top }}
  >
    {props.details ?? (!props.editing ? <div className="inspector-empty">未选择 Actor。</div> : null)}
    {!props.editing ? null : <>
    {props.tool === "place" || props.tool === "paint" || props.tool === "erase" ? <BrushSettingsSection
      tool={props.tool}
      settings={props.brushSettings}
      placePolicy={props.placeBrushPolicy}
      maxSize={brushLimitsForGrid(props.grid).size}
      maxSpacing={brushLimitsForGrid(props.grid).spacing}
      constrained={props.tool === "place" && props.brushConstrained}
      onSettings={props.onBrushSettings}
      onPlacePolicy={props.onPlaceBrushPolicy}
    /> : null}

    {props.regionBox ? <section className="workspace-section">
      <h3>选区 <span className="edit-menu-count">{boxSize(props.regionBox).join(" × ")}</span></h3>
      <RegionSection
        enabled
        box={props.regionBox}
        face={props.regionFace}
        grid={props.grid}
        onBox={props.onRegionBox}
        onApply={props.onRegionApply}
        showAirWall={props.zeroScaleGlassVisible === true && props.tool === "place"}
        onAirWallPreview={props.onAirWallPreview}
        onAirWallConfirm={props.onAirWallConfirm}
        airWallDisabled={props.airWallDisabled}
      />
    </section> : null}

    {props.showClipboard !== false ? <section className="workspace-section">
      <h3>剪贴板 {props.stamp ? <span className="edit-menu-count">{props.stamp.actors.length} 个</span> : null}</h3>
      <div className="editor-actions">
        <button
          type="button"
          className="secondary-command"
          disabled={props.selectionCount === 0}
          title={inputMode === "touch" ? "复制选中的方块" : "复制选中的方块（Ctrl+C）"}
          onClick={props.onCopy}
        ><ClipboardCopy size={14} />复制</button>
        <button
          type="button"
          className="secondary-command"
          disabled={props.selectionCount === 0}
          title={inputMode === "touch" ? "剪切选中的方块" : "剪切选中的方块（Ctrl+X）"}
          onClick={props.onCut}
        ><Scissors size={14} />剪切</button>
        <button
          type="button"
          className={`secondary-command${props.pasting ? " is-active" : ""}`}
          disabled={props.stamp === null}
          aria-pressed={props.pasting}
          title={inputMode === "touch" ? "粘贴：图章跟随手指，单指轻触放下" : "粘贴（Ctrl+V）：图章跟随光标，左键单击放下"}
          onClick={() => { onClose(); props.onPaste(); }}
        ><ClipboardPaste size={14} />粘贴</button>
      </div>
      {props.pasting ? <div className="editor-actions">
        <button
          type="button"
          className="secondary-command"
          title={inputMode === "touch" ? "旋转 90°" : "旋转 90°（R）"}
          onClick={props.onRotatePaste}
        ><RotateCw size={14} />旋转</button>
        <button
          type="button"
          className="secondary-command"
          title={inputMode === "touch" ? "结束粘贴" : "结束粘贴（Esc）"}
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
    </section> : null}

    {props.tool === "place" || props.tool === "paint" ? <section className="workspace-section">
      <h3>参数</h3>
      <div className="editor-fields">
        <div className="editor-field">
          <label htmlFor="edit-menu-color">颜色</label>
          <div className="editor-field-control">
            {/* The 涂装 brush lands on whatever is clicked, so only 放置 knows its block. */}
            <LinearColorInput id="edit-menu-color" color={props.color} onChange={props.onColor}
              itemId={props.tool === "place" ? props.itemId : null} />
            <button
              type="button"
              className="icon-button"
              disabled={isDefaultDyeColor(props.color)}
              title="恢复默认方块颜色"
              aria-label={props.tool === "place" ? "恢复放置物品的默认颜色" : "恢复涂装笔刷的默认颜色"}
              onClick={() => props.onColor([...DEFAULT_DYE_COLOR])}
            ><RotateCcw size={14} /></button>
            {props.tool === "place" ? <PaintPreview itemId={props.itemId} color={props.color} /> : null}
          </div>
        </div>
        {props.tool === "place" ? <div className="editor-field">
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
              title={inputMode === "touch" ? "旋转 90°" : "旋转 90°（R）"}
              aria-label="旋转 90 度"
              onClick={() => props.onRotation((props.rotationIndex + 1) % 4)}
            ><RotateCw size={14} /></button>
          </div>
        </div> : null}
        {props.tool === "place" ? <div
          className="build-limit-fields"
          role="group"
          aria-labelledby="edit-menu-build-limit-label"
        >
          <div className="build-limit-title" id="edit-menu-build-limit-label">建造限位</div>
          <div className="editor-field">
            <label htmlFor="edit-menu-build-x">X（YZ 面）</label>
            <div className="editor-field-control">
              <IntegerRangeInput
                id="edit-menu-build-x"
                ariaLabel="X 建造限位"
                min={0}
                max={Math.max(0, props.grid.x - 1)}
                step={1}
                value={Math.min(Math.max(0, props.grid.x - 1), props.buildX)}
                onChange={(value) => props.onBuildPlaneValue(0, value)}
              />
            </div>
          </div>
          <div className="editor-field">
            <label htmlFor="edit-menu-build-z">Z（XY 面）</label>
            <div className="editor-field-control">
              <IntegerRangeInput
                id="edit-menu-build-z"
                ariaLabel="Z 建造限位"
                min={0}
                max={Math.max(0, props.grid.z - 1)}
                step={1}
                value={Math.min(Math.max(0, props.grid.z - 1), props.buildZ)}
                onChange={(value) => props.onBuildPlaneValue(2, value)}
              />
            </div>
          </div>
        </div> : null}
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
    </section> : null}
    </>}
  </div>;
}
