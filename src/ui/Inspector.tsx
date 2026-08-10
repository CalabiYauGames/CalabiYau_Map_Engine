import { PanelRightClose } from "lucide-react";
import { Color } from "three";
import type { ActorRecord, ImportedMap, ItemCatalogEntry } from "../api/contracts";

interface InspectorProps {
  map: ImportedMap | null;
  actor: ActorRecord | null;
  item: ItemCatalogEntry | null;
  open: boolean;
  /**
   * The editor's own view of the selection, when edit mode is on.
   *
   * It replaces the read-only Actor section rather than joining it: the two
   * describe the same actor, one of them from the file as compiled and one from
   * the model as edited, and showing both invites reading the stale one.
   */
  editor?: React.ReactNode;
  /** What the header should say is selected, when the editor owns selection. */
  editorSummary?: string;
  onCollapse(): void;
}

const CATEGORY_LABELS: Record<string, string> = {
  BaseAtom: "基础模块",
  ConnectPrefab: "连接组件",
  DecorationPrefab: "装饰件",
  FunctionPrefab: "功能件",
};

const swatch = new Color();

function vector(values: number[]): string { return values.map((value) => value.toFixed(3)).join(", "); }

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

export function Inspector({ map, actor, item, open, editor, editorSummary, onCollapse }: InspectorProps) {
  if (!open) return null;
  return <aside className="inspector"><header><h2>检查器</h2><div className="inspector-header-meta">
    <span>{editor !== undefined ? editorSummary ?? "未选择" : actor ? `记录 ${actor.recordIndex}` : "未选择"}</span>
    <button className="icon-button" type="button" title="隐藏检查器" aria-label="隐藏检查器" aria-expanded onClick={onCollapse}><PanelRightClose size={16} /></button>
  </div></header>
    {map ? <section className="inspector-section"><h3>场景</h3><dl><div><dt>名称</dt><dd title={map.name}>{map.name}</dd></div><div><dt>版本</dt><dd>r{map.revision}</dd></div><div><dt>Scene</dt><dd className="mono" title={map.sceneKey}>{map.sceneKey.slice(0, 16)}</dd></div></dl></section> : null}
    {editor !== undefined ? editor : actor ? <section className="inspector-section"><h3>Actor</h3><dl>
      <div><dt>物件</dt><dd title={item?.blueprint}>{item?.name || `ItemID ${actor.itemId}`}</dd></div>
      {item ? <div><dt>类别</dt><dd>{CATEGORY_LABELS[item.category] ?? item.category}</dd></div> : null}
      <div><dt>actorId</dt><dd>{actor.actorId}</dd></div>
      <div><dt>itemId</dt><dd>{actor.itemId}</dd></div>
      <PaintRow actor={actor} item={item} />
      <div><dt>transform</dt><dd>{actor.transformMode}</dd></div>
      <div><dt>位置</dt><dd className="mono">{vector(actor.position)}</dd></div>
      <div><dt>旋转</dt><dd className="mono">{vector(actor.quaternion)}</dd></div>
      <div><dt>缩放</dt><dd className="mono">{vector(actor.scale)}</dd></div>
    </dl>{item?.description ? <p className="inspector-note">{item.description}</p> : null}</section> : <div className="inspector-empty">在视图中点击 Actor 以检查其 Transform。</div>}
  </aside>;
}
