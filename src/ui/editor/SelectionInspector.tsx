import { ClipboardCopy, Copy, Crosshair, RotateCcw, RotateCw, Trash2 } from "lucide-react";
import type { ItemCatalogEntry } from "../../api/contracts";
import {
  actorRotation,
  actorScale,
  withRotation,
  withScale,
  type EditorActor,
  type EditorTransform,
} from "../../editor/actors";
import type { Cell } from "../../editor/cells";
import { bytesOf, hexOf } from "../EditorPanel";
import { PaintPreview } from "./PaintPreview";

interface SelectionInspectorProps {
  /** The resolved selection, in id order. Empty when nothing is picked. */
  actors: EditorActor[];
  itemFor(itemId: number): ItemCatalogEntry | null;
  onPaint(color: [number, number, number]): void;
  onMoveTo(id: number, cell: Cell): void;
  onTransform(id: number, transform: EditorTransform): void;
  onMove(delta: Cell): void;
  onRotate(quarterTurns: number): void;
  onDuplicate(): void;
  onCopy(): void;
  onDelete(): void;
  onFocus(id: number): void;
}

const AXIS_LABELS = ["X", "Y", "Z"] as const;
const ROTATION_LABELS = ["俯仰", "偏航", "翻滚"] as const;

function NumberRow(props: {
  label: string;
  values: readonly number[];
  labels: readonly string[];
  step?: number;
  onChange(index: number, value: number): void;
}) {
  return <div className="editor-vector">
    <span className="editor-vector-label">{props.label}</span>
    <div>
      {props.values.map((value, index) => <label key={props.labels[index]} className="editor-vector-axis">
        <span>{props.labels[index]}</span>
        <input
          className="setting-number"
          type="number"
          step={props.step ?? 1}
          value={Number.isInteger(value) ? value : Number(value.toFixed(4))}
          onChange={(event) => {
            const next = Number(event.target.value);
            if (Number.isFinite(next)) props.onChange(index, next);
          }}
        />
      </label>)}
    </div>
  </div>;
}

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
    return <div className="inspector-empty">在视图中点击方块以选中；按住 Shift 可加选，拖拽可框选一片。</div>;
  }

  const bulk = <div className="editor-selection-actions">
    <button type="button" className="secondary-command" title="向左旋转 90°" onClick={() => props.onRotate(-1)}><RotateCcw size={14} /></button>
    <button type="button" className="secondary-command" title="向右旋转 90°（R）" onClick={() => props.onRotate(1)}><RotateCw size={14} /></button>
    <button type="button" className="secondary-command" title="向上复制一格（Ctrl+D）" onClick={props.onDuplicate}><Copy size={14} /></button>
    <button type="button" className="secondary-command" title="复制到剪贴板（Ctrl+C），可粘贴到别的地图" onClick={props.onCopy}><ClipboardCopy size={14} /></button>
    <button type="button" className="secondary-command is-danger" title="删除（Delete）" onClick={props.onDelete}><Trash2 size={14} /></button>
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
          {/* One block's own colour is what the dye lands on, so a preview is
              only honest when the whole selection is that block. */}
          {items.size === 1 ? <PaintPreview itemId={[...items][0]} color={painted} /> : null}
        </div>
      </div>
      {bulk}
      <p className="inspector-note">方向键移动整组，Page Up / Page Down 升降一层；也可以直接拖拽选中的方块整体移动。</p>
    </section>;
  }

  const actor = actors[0];
  const item = props.itemFor(actor.itemId);
  const cell = actor.transform.mode === 1 ? actor.transform.cell : null;
  const rotation = actorRotation(actor.transform);
  const scale = actorScale(actor.transform);

  return <section className="inspector-section">
    <h3>{actor.id < 0 ? "新增的方块" : `记录 ${actor.id}`}</h3>
    <dl>
      <div><dt>物件</dt><dd title={item?.blueprint}>{item?.name || `ItemID ${actor.itemId}`}</dd></div>
      <div><dt>itemId</dt><dd>{actor.itemId}</dd></div>
      <div><dt>transform</dt><dd>{actor.transform.mode === 1 ? "1（格对齐）" : "2（自由）"}</dd></div>
    </dl>

    {cell
      ? <NumberRow
        label="格坐标"
        labels={AXIS_LABELS}
        values={cell}
        onChange={(index, value) => {
          const next: Cell = [...cell];
          next[index] = Math.round(value);
          props.onMoveTo(actor.id, next);
        }}
      />
      : <NumberRow
        label="位置 cm"
        labels={AXIS_LABELS}
        step={10}
        values={(actor.transform as Extract<EditorTransform, { mode: 2 }>).location}
        onChange={(index, value) => {
          const free = { ...(actor.transform as Extract<EditorTransform, { mode: 2 }>) };
          const location: [number, number, number] = [...free.location];
          location[index] = value;
          props.onTransform(actor.id, { ...free, location });
        }}
      />}

    <NumberRow
      label="旋转 °"
      labels={ROTATION_LABELS}
      step={15}
      values={rotation}
      onChange={(index, value) => {
        const next: [number, number, number] = [...rotation];
        next[index] = value;
        props.onTransform(actor.id, withRotation(actor.transform, next));
      }}
    />
    <NumberRow
      label="缩放"
      labels={AXIS_LABELS}
      step={0.25}
      values={scale}
      onChange={(index, value) => {
        if (value === 0) return;
        const next: [number, number, number] = [...scale];
        next[index] = value;
        props.onTransform(actor.id, withScale(actor.transform, next));
      }}
    />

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
            <span className="setting-value">{actor.color ? hexOf(actor.color) : "无颜色数据"}</span>
            {actor.color ? <PaintPreview itemId={actor.itemId} color={actor.color} /> : null}
          </>}
      </div>
    </div>

    <div className="editor-selection-actions">
      <button type="button" className="secondary-command" title="聚焦（F）" onClick={() => props.onFocus(actor.id)}><Crosshair size={14} /></button>
      <button type="button" className="secondary-command" title="向左旋转 90°" onClick={() => props.onRotate(-1)}><RotateCcw size={14} /></button>
      <button type="button" className="secondary-command" title="向右旋转 90°（R）" onClick={() => props.onRotate(1)}><RotateCw size={14} /></button>
      <button type="button" className="secondary-command" title="向上复制一格（Ctrl+D）" onClick={props.onDuplicate}><Copy size={14} /></button>
      <button type="button" className="secondary-command" title="复制到剪贴板（Ctrl+C），可粘贴到别的地图" onClick={props.onCopy}><ClipboardCopy size={14} /></button>
      <button type="button" className="secondary-command is-danger" title="删除（Delete）" onClick={props.onDelete}><Trash2 size={14} /></button>
    </div>
    {item?.description ? <p className="inspector-note">{item.description}</p> : null}
  </section>;
}
