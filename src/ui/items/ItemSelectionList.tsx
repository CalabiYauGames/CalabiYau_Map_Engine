// 中文：可搜索的物品目录选择列表，放置工具与数据工具共用（单选/多选）。
import { useMemo, useState } from "react";
import { Check, Link2, Search, Sparkles, TriangleAlert } from "lucide-react";
import type { ItemCatalogEntry } from "../../api/contracts";
import type { AssetLookup } from "../../api/loadAssetMap";
import type { IconLibrary } from "../../api/loadIconLibrary";

const CATEGORY_LABELS: Record<string, string> = {
  BaseAtom: "基础模块",
  ConnectPrefab: "连接组件",
  DecorationPrefab: "装饰件",
  FunctionPrefab: "功能件",
};

/** Categories in the order a builder reaches for them, not the table's. */
const CATEGORY_ORDER = ["BaseAtom", "DecorationPrefab", "FunctionPrefab", "ConnectPrefab"];

const SOURCE_FILTERS = [
  { value: "player", label: "玩家" },
  { value: "official", label: "官方" },
] as const;

type ItemFilter =
  | { kind: "source"; value: typeof SOURCE_FILTERS[number]["value"] }
  | { kind: "category"; value: string };

interface ItemSelectionListCommonProps {
  items: readonly ItemCatalogEntry[] | null;
  assets?: AssetLookup | null;
  icons?: IconLibrary | null;
  recentItemIds?: readonly number[];
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  searchAriaLabel?: string;
  unavailableMessage?: string;
  /** Placement cares whether this viewer can draw an item; data filters do not. */
  showModelAvailability?: boolean;
  /** The editor explains missing optional libraries; compact embedded pickers stay quiet. */
  showLibraryNotes?: boolean;
}

interface SingleItemSelectionProps extends ItemSelectionListCommonProps {
  selectionMode: "single";
  selectedItemId: number | null;
  onSelect(itemId: number): void;
}

interface MultipleItemSelectionProps extends ItemSelectionListCommonProps {
  selectionMode: "multiple";
  selectedItemIds: readonly number[];
  onSelectionChange(itemIds: number[]): void;
}

export type ItemSelectionListProps = SingleItemSelectionProps | MultipleItemSelectionProps;

const RESULT_LIMIT = 240;

function categoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? category;
}

function matches(item: ItemCatalogEntry, query: string): boolean {
  if (!query) return true;
  const needle = query.toLowerCase();
  return item.name.toLowerCase().includes(needle)
    || String(item.id) === query
    || item.blueprint.toLowerCase().includes(needle)
    || item.description.toLowerCase().includes(needle);
}

function matchesFilter(item: ItemCatalogEntry, filter: ItemFilter | null): boolean {
  if (filter === null) return true;
  if (filter.kind === "category") return item.category === filter.value;
  return filter.value === "official"
    ? item.unlockType === "Official"
    : item.unlockType !== "Official";
}

function isActiveFilter(filter: ItemFilter | null, kind: ItemFilter["kind"], value: string): boolean {
  return filter?.kind === kind && filter.value === value;
}

/** The game's own picture of one item, or the space where it would be. */
function ItemIcon({ url }: { url: string | undefined }) {
  return url
    ? <img className="palette-icon" src={url} alt="" loading="lazy" decoding="async" draggable={false} />
    : <span className="palette-icon is-blank" aria-hidden="true" />;
}

/**
 * Searchable Item catalog selection shared by placement and data tools.
 *
 * Selection is controlled by the caller. Single mode replaces the current
 * value; multiple mode toggles one ID and returns a deduplicated numeric list.
 * Which catalog rows are eligible is also the caller's policy: the editor can
 * omit hidden suite members while an inspection tool can include them.
 */
export function ItemSelectionList(props: ItemSelectionListProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ItemFilter | null>(null);
  const items = props.items;
  const recentItemIds = props.recentItemIds ?? [];
  const selectedIds = new Set(props.selectionMode === "single"
    ? props.selectedItemId === null ? [] : [props.selectedItemId]
    : props.selectedItemIds);

  const categories = useMemo(() => {
    const present = new Set((items ?? []).map((item) => item.category));
    return [
      ...CATEGORY_ORDER.filter((name) => present.has(name)),
      ...[...present].filter((name) => !CATEGORY_ORDER.includes(name)),
    ];
  }, [items]);

  const visible = useMemo(() => {
    // 中文：先按分类顺序再按物品 order 排序，符合建造时的取用习惯。
    const rank = (item: ItemCatalogEntry): number => {
      const category = CATEGORY_ORDER.indexOf(item.category);
      return (category < 0 ? CATEGORY_ORDER.length : category) * 100000 + item.order;
    };
    return (items ?? [])
      .filter((item) => matchesFilter(item, filter) && matches(item, query))
      .sort((a, b) => rank(a) - rank(b) || a.id - b.id);
  }, [filter, items, query]);

  const byId = useMemo(() => new Map((items ?? []).map((item) => [item.id, item])), [items]);
  const recent = recentItemIds
    .map((id) => byId.get(id))
    .filter((item): item is ItemCatalogEntry => item !== undefined && matchesFilter(item, filter));
  const drawable = (id: number): boolean => {
    const parts = props.assets?.partsByItemId.get(id);
    return parts !== undefined && parts.length > 0;
  };
  const choose = (itemId: number): void => {
    if (props.disabled) return;
    if (props.selectionMode === "single") {
      props.onSelect(itemId);
      return;
    }
    const current = [...new Set(props.selectedItemIds)];
    const next = selectedIds.has(itemId)
      ? current.filter((id) => id !== itemId)
      : [...current, itemId];
    props.onSelectionChange(next);
  };

  if (items === null) {
    return <p className="editor-note"><TriangleAlert size={12} aria-hidden="true" /> {props.unavailableMessage ?? "物品表未加载。"}</p>;
  }

  const rootClass = ["item-selection-list", props.className].filter(Boolean).join(" ");
  const listLabel = props.ariaLabel ?? "物品选择列表";
  return <div className={rootClass} data-selection-mode={props.selectionMode}>
    <label className="palette-search">
      <Search size={13} aria-hidden="true" />
      <input
        type="search"
        value={query}
        placeholder="搜索名称或 ItemID"
        aria-label={props.searchAriaLabel ?? "搜索物品"}
        disabled={props.disabled}
        onChange={(event) => setQuery(event.target.value)}
      />
    </label>
    <div className="palette-filters" role="group" aria-label={`${listLabel}筛选`}>
      <button
        type="button"
        className={filter === null ? "is-active" : ""}
        aria-pressed={filter === null}
        disabled={props.disabled}
        onClick={() => setFilter(null)}
      >全部</button>
      {SOURCE_FILTERS.map(({ value, label }) => {
        const active = isActiveFilter(filter, "source", value);
        return <button
          key={value}
          type="button"
          className={active ? "is-active" : ""}
          aria-pressed={active}
          disabled={props.disabled}
          onClick={() => setFilter(active ? null : { kind: "source", value })}
        >{label}</button>;
      })}
      {categories.map((name) => {
        const active = isActiveFilter(filter, "category", name);
        return <button
          key={name}
          type="button"
          className={active ? "is-active" : ""}
          aria-pressed={active}
          disabled={props.disabled}
          onClick={() => setFilter(active ? null : { kind: "category", value: name })}
        >{categoryLabel(name)}</button>;
      })}
    </div>
    {recent.length > 0 && !query ? <div className="palette-recent">
      <h4>最近</h4>
      <div>
        {recent.map((item) => {
          const selected = selectedIds.has(item.id);
          return <button
            key={item.id}
            type="button"
            className={`palette-chip${selected ? " is-active" : ""}`}
            title={`${item.name}（${item.id}）`}
            aria-pressed={selected}
            disabled={props.disabled}
            onClick={() => choose(item.id)}
          ><ItemIcon url={props.icons?.urlById.get(item.id)} />{item.name}</button>;
        })}
      </div>
    </div> : null}
    <ul className="palette-list" aria-label={listLabel}>
      {/* 中文：最多渲染 240 行，避免超长目录拖慢侧栏。 */}
      {visible.slice(0, RESULT_LIMIT).map((item) => {
        const selected = selectedIds.has(item.id);
        return <li key={item.id}>
          <button
            type="button"
            aria-pressed={selected}
            className={`palette-row${selected ? " is-active" : ""}`}
            title={item.description || item.blueprint}
            disabled={props.disabled}
            onClick={() => choose(item.id)}
          >
            <ItemIcon url={props.icons?.urlById.get(item.id)} />
            <span className="palette-row-name">{item.name}</span>
            {props.selectionMode === "multiple" && selected
              ? <Check size={12} className="palette-row-selected" aria-hidden="true" />
              : null}
            {item.connectItemId ? <Link2 size={11} className="palette-row-flag" aria-label="套件：需要放置两次" /> : null}
            {item.colorable ? <Sparkles size={11} className="palette-row-flag" aria-label="可涂装" /> : null}
            {props.showModelAvailability && !drawable(item.id)
              ? <TriangleAlert size={11} className="palette-row-warn" aria-label="无模型，显示为占位块" />
              : null}
            <span className="palette-row-id">{item.id}</span>
          </button>
        </li>;
      })}
    </ul>
    {visible.length === 0 ? <p className="editor-note">没有匹配的物品。</p> : null}
    {visible.length > RESULT_LIMIT ? <p className="editor-note">另有 {visible.length - RESULT_LIMIT} 项未显示，继续输入以缩小范围。</p> : null}
    {props.showLibraryNotes && props.icons == null
      ? <p className="editor-note"><TriangleAlert size={12} aria-hidden="true" /> 图标库未加载，运行 python -m tools.map_baker icons 可显示官方图标。</p>
      : null}
  </div>;
}
