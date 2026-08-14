import { Axis3d, ClipboardCopy, Copy, Crosshair, FlipHorizontal2, FlipVertical2, Link2, Link2Off, RotateCcw, RotateCw, Trash2, X } from "lucide-react";
import type { ItemAttribute, ItemCatalogEntry } from "../../api/contracts";
import {
  actorLocation,
  actorCell,
  actorRotation,
  actorScale,
  DEFAULT_DYE_COLOR,
  HORIZONTALLY_MIRRORABLE_SLOPE_ITEM_ID,
  isDefaultDyeColor,
  offsetTransform,
  transformCapabilities,
  transformForMode,
  withRotation,
  withScale,
  type EditorActor,
  type EditorTransform,
  type PersistentTransformMode,
  type TransformAxis,
} from "../../editor/actors";
import type { Cell } from "../../editor/cells";
import type { EditorLink } from "../../editor/links";
import { bytesOf, hexOf } from "./hex";
import { NumberRow } from "./NumberRow";
import { PaintPreview } from "./PaintPreview";
import { ParameterSection } from "./ParameterSection";

interface SelectionInspectorProps {
  /** The resolved selection, in id order. Empty when nothing is picked. */
  actors: EditorActor[];
  itemFor(itemId: number): ItemCatalogEntry | null;
  /** The mode the item's native Actor will select when the game saves it. */
  transformModeFor(actor: EditorActor): PersistentTransformMode;
  onPaint(color: [number, number, number]): void;
  onMoveTo(id: number, cell: Cell): void;
  onTransform(id: number, transform: EditorTransform): void;
  onMove(delta: Cell): void;
  onRotate(quarterTurns: number): void;
  onFlip(axis: TransformAxis): void;
  onMirrorSlopeHorizontal(): void;
  onDuplicate(): void;
  onCopy(): void;
  onDelete(): void;
  /** Drop the editable actor selection without changing the map. */
  onClearSelection(): void;
  onFocus(id: number): void;
  /** What this actor is attached to, in the model's own ids. */
  linkFor(id: number): EditorLink | null;
  /** Detach it, leaving both actors where they are. */
  onDisconnect(id: number): void;
  /** The gameplay attribute behind an ID from an item's `customProperty`. */
  attributeFor(id: number): ItemAttribute | null;
  /** Write the whole parameter array onto every selected actor. */
  onParams(values: number[]): void;
}

const AXIS_LABELS = ["X", "Y", "Z"] as const;
const ROTATION_LABELS = ["俯仰", "偏航", "翻滚"] as const;
const TRANSFORM_LABELS = {
  1: "1（网格 / 单位缩放 / 仅偏航）",
  2: "2（完整浮点变换）",
  3: "3（轴对齐 / 整数缩放）",
} as const;

/**
 * What is selected, and the handful of things you can do to it from a form.
 *
 * The viewport is the right place for the operations a builder repeats -- place
 * against a face, drag out a wall -- and a form is the right place for the ones
 * that need a number: a block exactly at cell 64/64/12, a slope at 1x1x1.4142.
 * So this shows the same values the file stores, in the file's own units, and
 * writes them straight back.
 *
 * A multiple selection deliberately drops to verbs only. Showing one actor's
 * position for forty of them would be a lie, and showing forty rows would be a
 * list nobody scrolls.
 */
export function SelectionInspector(props: SelectionInspectorProps) {
  const { actors } = props;
  if (actors.length === 0) {
    return <div className="inspector-empty">选择：左键单击方块，中键拖动选择区域；按住 Shift 可加选。</div>;
  }

  const persistentTransforms = actors.map((actor) => transformForMode(actor.transform, props.transformModeFor(actor)));
  const canRotateYaw = transformCapabilities(persistentTransforms).rotateAxes[1];
  const cells = persistentTransforms.map(actorCell);
  const canFlip = ([0, 1, 2] as const).map((axis) =>
    cells.some((cell) => cell[axis] !== cells[0][axis])) as [boolean, boolean, boolean];
  const canMirrorSlopeHorizontal = actors.length === 1
    && actors[0].itemId === HORIZONTALLY_MIRRORABLE_SLOPE_ITEM_ID
    && persistentTransforms[0].mode === 2;

  const bulk = <div className="editor-selection-actions">
    <button
      type="button"
      className="secondary-command"
      title="取消选择（Esc）"
      aria-label="取消编辑选择"
      onClick={props.onClearSelection}
    ><X size={14} /></button>
    <button
      type="button"
      className="secondary-command"
      title="向左旋转 90°"
      aria-label="向左旋转 90°"
      disabled={!canRotateYaw}
      onClick={() => props.onRotate(-1)}
    ><RotateCcw size={14} /></button>
    <button
      type="button"
      className="secondary-command"
      title="向右旋转 90°（R）"
      aria-label="向右旋转 90°"
      disabled={!canRotateYaw}
      onClick={() => props.onRotate(1)}
    ><RotateCw size={14} /></button>
    <button type="button" className="secondary-command" title="向上复制一格（Ctrl+D）" onClick={props.onDuplicate}><Copy size={14} /></button>
    <button type="button" className="secondary-command" title="复制到剪贴板（Ctrl+C），可粘贴到别的地图" onClick={props.onCopy}><ClipboardCopy size={14} /></button>
    <button type="button" className="secondary-command is-danger" title="删除（Delete）" onClick={props.onDelete}><Trash2 size={14} /></button>
  </div>;

  const flips = <div
    className="editor-selection-actions editor-selection-flips"
    role="group"
    aria-label={canMirrorSlopeHorizontal ? "斜坡与布局翻转" : "布局翻转"}
  >
    <button
      type="button"
      className="secondary-command"
      title={canMirrorSlopeHorizontal ? "水平翻转斜坡（X 轴）" : "左右翻转布局（X 轴）"}
      aria-label={canMirrorSlopeHorizontal ? "水平翻转斜坡（X 轴）" : "左右翻转布局（X 轴）"}
      disabled={!canFlip[0] && !canMirrorSlopeHorizontal}
      onClick={() => canMirrorSlopeHorizontal ? props.onMirrorSlopeHorizontal() : props.onFlip(0)}
    ><FlipHorizontal2 size={14} />{canMirrorSlopeHorizontal ? "水平翻转" : "左右翻转"}</button>
    <button
      type="button"
      className="secondary-command"
      title="前后翻转布局（Y 轴）"
      aria-label="前后翻转布局（Y 轴）"
      disabled={!canFlip[1]}
      onClick={() => props.onFlip(1)}
    ><Axis3d size={14} />前后翻转</button>
    <button
      type="button"
      className="secondary-command"
      title="上下翻转布局（Z 轴）"
      aria-label="上下翻转布局（Z 轴）"
      disabled={!canFlip[2]}
      onClick={() => props.onFlip(2)}
    ><FlipVertical2 size={14} />上下翻转</button>
  </div>;

  if (actors.length > 1) {
    const items = new Set(actors.map((actor) => actor.itemId));
    const painted = actors.find((actor) => actor.color !== null)?.color ?? [255, 255, 255];
    return <section className="inspector-section">
      <h3>选中 {actors.length} 个</h3>
      <dl>
        <div><dt>物件</dt><dd>{items.size === 1 ? props.itemFor([...items][0])?.name ?? `ItemID ${[...items][0]}` : `${items.size} 种`}</dd></div>
      </dl>
      <div className="editor-field">
        <label htmlFor="selection-color">统一涂装</label>
        <div className="editor-field-control">
          <input
            id="selection-color"
            className="setting-color"
            type="color"
            value={hexOf(painted)}
            onChange={(event) => props.onPaint(bytesOf(event.target.value))}
          />
          <button
            type="button"
            className="icon-button"
            disabled={actors.every((actor) => isDefaultDyeColor(actor.color))}
            title="恢复默认方块颜色"
            aria-label="恢复选中方块的默认颜色"
            onClick={() => props.onPaint([...DEFAULT_DYE_COLOR])}
          ><RotateCcw size={14} /></button>
          {/* One block's own colour is what the dye lands on, so a preview is
              only honest when the whole selection is that block. */}
          {items.size === 1 ? <PaintPreview itemId={[...items][0]} color={painted} /> : null}
        </div>
      </div>
      {bulk}
      {flips}
      <p className="inspector-note">方向键移动整组，Page Up / Page Down 升降一层；也可以直接拖拽选中的方块整体移动。</p>
      {/* Only when the whole selection is one item: two items' parameter
          arrays mean different things slot for slot, and writing one over the
          other would be nonsense rather than a bulk edit. The values shown are
          the first actor's, and applying writes them to all. */}
      {items.size === 1 ? <ParameterSection
        customProperty={props.itemFor([...items][0])?.customProperty ?? []}
        attributeFor={props.attributeFor}
        values={actors[0].params}
        actorCount={actors.length}
        onChange={props.onParams}
      /> : null}
    </section>;
  }

  const actor = actors[0];
  const item = props.itemFor(actor.itemId);
  const transform = persistentTransforms[0];
  const cell = transform.mode === 1 ? transform.cell : null;
  const location = actorLocation(transform);
  const rotation = actorRotation(transform);
  const scale = actorScale(transform);
  const flattened = scale.some((axis) => axis === 0);

  return <section className="inspector-section">
    <h3>{actor.id < 0 ? "新增的方块" : `记录 ${actor.id}`}</h3>
    <dl>
      <div><dt>物件</dt><dd title={item?.blueprint}>{item?.name || `ItemID ${actor.itemId}`}</dd></div>
      <div><dt>itemId</dt><dd>{actor.itemId}</dd></div>
      <div><dt>transform</dt><dd>{TRANSFORM_LABELS[transform.mode]}</dd></div>
    </dl>

    <LinkRow actor={actor} {...props} />

    <ParameterSection
      customProperty={item?.customProperty ?? []}
      attributeFor={props.attributeFor}
      values={actor.params}
      actorCount={1}
      onChange={props.onParams}
    />

    {cell ? <NumberRow
      label="格坐标"
      labels={AXIS_LABELS}
      values={cell}
      onChange={(index, value) => {
        const next: Cell = [...cell];
        next[index] = Math.round(value);
        props.onMoveTo(actor.id, next);
      }}
    /> : null}
    {/* Always shown in the native record's own units. Mode 1 values snap back
        to its compact grid because the game cannot persist an offset within a
        cell; modes 2 and 3 retain their full floating-point location. */}
    <NumberRow
      label="位置 cm"
      labels={AXIS_LABELS}
      step={10}
      values={location}
      onChange={(index, value) => {
        const delta: [number, number, number] = [0, 0, 0];
        delta[index] = value - location[index];
        props.onTransform(actor.id, offsetTransform(transform, delta));
      }}
    />

    <NumberRow
      label="旋转 °"
      labels={ROTATION_LABELS}
      step={transform.mode === 1 ? 90 : 15}
      disabled={transform.mode === 3}
      disabledAxes={transform.mode === 1 ? [true, false, true] : undefined}
      values={rotation}
      onChange={(index, value) => {
        const next: [number, number, number] = [...rotation];
        next[index] = value;
        props.onTransform(actor.id, withRotation(transform, next));
      }}
    />
    {/* Zero is a legal scale and is passed straight through. The game draws
        such a block as nothing at all, which is a thing a builder can genuinely
        want -- a marker that has to exist in the file without being seen -- and
        refusing it here would be second-guessing a request the format supports.
        The note is because an invisible block is otherwise indistinguishable
        from one that failed to appear. */}
    <NumberRow
      label="缩放"
      labels={AXIS_LABELS}
      step={transform.mode === 3 ? 1 : 0.25}
      min={transform.mode === 3 ? 0 : undefined}
      max={transform.mode === 3 ? 255 : undefined}
      disabled={transform.mode === 1}
      values={scale}
      onChange={(index, value) => {
        const next: [number, number, number] = [...scale];
        next[index] = value;
        props.onTransform(actor.id, withScale(transform, next));
      }}
    />
    {flattened ? <p className="inspector-note">有一个轴的缩放为 0，这个方块在游戏里不会被画出来。</p> : null}

    <div className="editor-field">
      <label htmlFor="actor-color">涂装</label>
      <div className="editor-field-control">
        {item !== null && !item.colorable
          ? <span className="editor-note">该物件不可涂色</span>
          : <>
            <input
              id="actor-color"
              className="setting-color"
              type="color"
              value={hexOf(actor.color ?? [255, 255, 255])}
              onChange={(event) => props.onPaint(bytesOf(event.target.value))}
            />
            <button
              type="button"
              className="icon-button"
              disabled={isDefaultDyeColor(actor.color)}
              title="恢复默认方块颜色"
              aria-label="恢复该方块的默认颜色"
              onClick={() => props.onPaint([...DEFAULT_DYE_COLOR])}
            ><RotateCcw size={14} /></button>
            <span className="setting-value">{actor.color ? hexOf(actor.color) : "无颜色数据"}</span>
            {actor.color ? <PaintPreview itemId={actor.itemId} color={actor.color} /> : null}
          </>}
      </div>
    </div>

    <div className="editor-selection-actions">
      <button
        type="button"
        className="secondary-command"
        title="取消选择（Esc）"
        aria-label="取消编辑选择"
        onClick={props.onClearSelection}
      ><X size={14} /></button>
      <button type="button" className="secondary-command" title="聚焦（F）" onClick={() => props.onFocus(actor.id)}><Crosshair size={14} /></button>
      <button
        type="button"
        className="secondary-command"
        title="向左旋转 90°"
        aria-label="向左旋转 90°"
        disabled={!canRotateYaw}
        onClick={() => props.onRotate(-1)}
      ><RotateCcw size={14} /></button>
      <button
        type="button"
        className="secondary-command"
        title="向右旋转 90°（R）"
        aria-label="向右旋转 90°"
        disabled={!canRotateYaw}
        onClick={() => props.onRotate(1)}
      ><RotateCw size={14} /></button>
      <button type="button" className="secondary-command" title="向上复制一格（Ctrl+D）" onClick={props.onDuplicate}><Copy size={14} /></button>
      <button type="button" className="secondary-command" title="复制到剪贴板（Ctrl+C），可粘贴到别的地图" onClick={props.onCopy}><ClipboardCopy size={14} /></button>
      <button type="button" className="secondary-command is-danger" title="删除（Delete）" onClick={props.onDelete}><Trash2 size={14} /></button>
    </div>
    {flips}
    {item?.description ? <p className="inspector-note">{item.description}</p> : null}
  </section>;
}


/**
 * What this actor is connected to, and the one verb that applies.
 *
 * Worth its own row because a connection is invisible in the viewport except
 * as a line: a 传送门's exit is a prefab like any other, and which entrance it
 * belongs to is a fact only the file knows. Deleting is deliberately not
 * offered here -- a pair member takes its partner with it, which belongs on the
 * delete button where the count can say so.
 */
function LinkRow({ actor, linkFor, itemFor, onFocus, onDisconnect }: SelectionInspectorProps & { actor: EditorActor }) {
  const link = linkFor(actor.id);
  if (!link) return null;
  const isMain = link.main === actor.id;
  const others = isMain ? link.children : [link.main];
  const label = link.kind === "pair" ? "套件配对" : isMain ? "已连接" : "所属主件";
  return <div className="editor-field">
    <label>{label}</label>
    <div className="editor-field-control">
      <span className="editor-note"><Link2 size={12} aria-hidden="true" /> {others.length === 1 ? "1 个" : `${others.length} 个`}</span>
      {others.slice(0, 6).map((id) => <button
        key={id}
        type="button"
        className="secondary-command"
        title="定位到它"
        onClick={() => onFocus(id)}
      ><Crosshair size={12} /></button>)}
      {/* A pair cannot be taken apart: neither half is placeable on its own, so
          "detach" would leave two records the game can spawn and never use. */}
      {link.kind === "group" ? <button
        type="button"
        className="secondary-command"
        title="解除连接（两个方块都保留）"
        onClick={() => onDisconnect(actor.id)}
      ><Link2Off size={12} /></button> : null}
    </div>
    {link.kind === "pair"
      ? <p className="inspector-note">套件的两半必须同时存在，删除其一会一并删除另一半。</p>
      : itemFor(link.main)?.childItemId
        ? <p className="inspector-note">子件顺序即路径顺序，用「连接」工具按顺序重新点击可以重排。</p>
        : null}
  </div>;
}
