// 中文：只读 Actor 检查器：展示所选对象的类别、涂装与变换数据。
import { Color } from "three";
import type { ActorRecord, ItemCatalogEntry } from "../api/contracts";

interface ActorInspectorProps {
  actor: ActorRecord | null;
  item: ItemCatalogEntry | null;
}

const CATEGORY_LABELS: Record<string, string> = {
  BaseAtom: "基础模块",
  ConnectPrefab: "连接组件",
  DecorationPrefab: "装饰件",
  FunctionPrefab: "功能件",
};

const swatch = new Color();

function vector(values: number[]): string { return values.map((value) => value.toFixed(3)).join(", "); }

const TRANSFORM_LABELS: Record<number, string> = {
  1: "1（网格位置、单位缩放、四向偏航）",
  2: "2（完整位置、浮点缩放、三轴旋转）",
  3: "3（完整位置、0–255 整数缩放、无旋转）",
};

/** Convert one linear working-space colour to a CSS sRGB string. */
function cssColor(color: [number, number, number]): string {
  return swatch.fromArray(color).getStyle();
}

function PaintRow({ actor, item }: { actor: ActorRecord; item: ItemCatalogEntry | null }) {
  if (item !== null && !item.colorable) return <div><dt>涂装</dt><dd>不可涂色</dd></div>;
  if (!actor.hasColor) return <div><dt>涂装</dt><dd>无颜色数据</dd></div>;
  return <div><dt>涂装</dt><dd className="mono">
    <span className="swatch" style={{ background: cssColor(actor.color) }} aria-hidden="true" />
    {vector(actor.color)}
  </dd></div>;
}

/** Read-only details for the actor selected in the rendered scene. */
// 中文：渲染场景中当前选中 Actor 的只读详情。
export function ActorInspector({ actor, item }: ActorInspectorProps) {
  if (!actor) return <div className="inspector-empty">未选择 Actor。</div>;
  return <section className="inspector-section">
    <h3>Actor <span className="edit-menu-count">记录 {actor.recordIndex}</span></h3>
    <dl>
      <div><dt>物件</dt><dd title={item?.blueprint}>{item?.name || `ItemID ${actor.itemId}`}</dd></div>
      {item ? <div><dt>类别</dt><dd>{CATEGORY_LABELS[item.category] ?? item.category}</dd></div> : null}
      <div><dt>actorId</dt><dd>{actor.actorId}</dd></div>
      <div><dt>itemId</dt><dd>{actor.itemId}</dd></div>
      <PaintRow actor={actor} item={item} />
      <div><dt>transform</dt><dd>{TRANSFORM_LABELS[actor.transformMode] ?? actor.transformMode}</dd></div>
      <div><dt>位置</dt><dd className="mono">{vector(actor.position)}</dd></div>
      <div><dt>旋转</dt><dd className="mono">{vector(actor.quaternion)}</dd></div>
      <div><dt>缩放</dt><dd className="mono">{vector(actor.scale)}</dd></div>
    </dl>
    {item?.description ? <p className="inspector-note">{item.description}</p> : null}
  </section>;
}
