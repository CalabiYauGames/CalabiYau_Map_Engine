import { useMemo, useState } from "react";
import { Link2, Search, Sparkles, TriangleAlert } from "lucide-react";
import type { ItemCatalogEntry } from "../../api/contracts";
import type { AssetLookup } from "../../api/loadAssetMap";
import type { IconLibrary } from "../../api/loadIconLibrary";
import { MOSA_SETTINGS_ITEM_ID } from "../../editor/actors";

interface ItemPaletteProps {
  items: ItemCatalogEntry[] | null;
  assets: AssetLookup | null;
  icons: IconLibrary | null;
  selectedItemId: number;
  recentItemIds: number[];
  onSelect(itemId: number): void;
}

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

type PaletteFilter =
  | { kind: "source"; value: typeof SOURCE_FILTERS[number]["value"] }
  | { kind: "category"; value: string };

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

function matchesFilter(item: ItemCatalogEntry, filter: PaletteFilter | null): boolean {
  if (filter === null) return true;
  if (filter.kind === "category") return item.category === filter.value;
  return filter.value === "official"
    ? item.unlockType === "Official"
    : item.unlockType !== "Official";
}

function isActiveFilter(filter: PaletteFilter | null, kind: PaletteFilter["kind"], value: string): boolean {
  return filter?.kind === kind && filter.value === value;
}

/**
 * The game's own picture of one item, or the space where it would be.
 *
 * Decorative: the row spells the item's name out beside it, so a screen reader
 * that also read the picture would say everything twice. The empty span is not
 * decoration though -- it is what keeps a row whose icon did not bake lined up
 * with the rows around it instead of sliding its name left.
 *
 * `loading="lazy"` is the whole reason the icons are separate files: the list
 * carries a couple of hundred rows and shows a dozen.
 */
function ItemIcon({ url }: { url: string | undefined }) {
  return url
    ? <img className="palette-icon" src={url} alt="" loading="lazy" decoding="async" draggable={false} />
    : <span className="palette-icon is-blank" aria-hidden="true" />;
}

/**
 * Which item the place tool writes.
 *
 * Ordered by the catalog's own `order` inside each category, because that is
 * the order the game's build menu shows and a builder's muscle memory is
 * already tuned to it. Search is over name, blueprint, description and the raw
 * ItemID -- the last one because a map's inspector reports ids, and hunting for
 * "the thing that was 121" is a real thing to want.
 *
 * Each row carries the icon the game's own build menu draws for that item.
 * Several of the items are told apart by their material rather than their name
 * -- 冰雕 comes in a dozen shapes and the hazard volumes in six colours -- and
 * a picture settles in one glance what a name and an ItemID leave open.
 *
 * An item with no baked geometry is listed rather than hidden: it is perfectly
 * placeable and the game will draw it, this viewer just cannot. Saying so on
 * the row is honest; leaving it out would look like the item does not exist.
 */
export function ItemPalette({ items, assets, icons, selectedItemId, recentItemIds, onSelect }: ItemPaletteProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<PaletteFilter | null>(null);

  /**
   * Everything the build menu offers, which is not everything in the table.
   *
   * The second half of a 功能套件 -- 92 and 113 -- is placed by placing its
   * parent and cannot stand alone, which is exactly why the shipped table gives
   * those two rows no display name at all. Item 999 is also table-backed, but it
   * is the hidden singleton owned by the push-tower V panel rather than a block.
   */
  const placeable = useMemo(
    () => (items ?? []).filter((item) => (
      item.id !== MOSA_SETTINGS_ITEM_ID && item.name.trim().length > 0
    )),
    [items],
  );

  const categories = useMemo(() => {
    const present = new Set(placeable.map((item) => item.category));
    return [...CATEGORY_ORDER.filter((name) => present.has(name)), ...[...present].filter((name) => !CATEGORY_ORDER.includes(name))];
  }, [placeable]);

  const visible = useMemo(() => {
    const rank = (item: ItemCatalogEntry) => CATEGORY_ORDER.indexOf(item.category) * 100000 + item.order;
    return placeable
      .filter((item) => matchesFilter(item, filter) && matches(item, query))
      .sort((a, b) => rank(a) - rank(b));
  }, [placeable, filter, query]);

  const byId = useMemo(() => new Map(placeable.map((item) => [item.id, item])), [placeable]);
  const recent = recentItemIds
    .map((id) => byId.get(id))
    .filter((item): item is ItemCatalogEntry => item !== undefined && matchesFilter(item, filter));
  const drawable = (id: number): boolean => {
    const parts = assets?.partsByItemId.get(id);
    return parts !== undefined && parts.length > 0;
  };

  if (!items) {
    return <p className="editor-note"><TriangleAlert size={12} aria-hidden="true" /> 物品表未加载，只能按 ItemID 放置。</p>;
  }

  return <div className="item-palette">
    <label className="palette-search">
      <Search size={13} aria-hidden="true" />
      <input
        type="search"
        value={query}
        placeholder="搜索名称或 ItemID"
        aria-label="搜索物品"
        onChange={(event) => setQuery(event.target.value)}
      />
    </label>
    <div className="palette-filters" role="group" aria-label="物品筛选">
      <button
        type="button"
        className={filter === null ? "is-active" : ""}
        aria-pressed={filter === null}
        onClick={() => setFilter(null)}
      >全部</button>
      {SOURCE_FILTERS.map(({ value, label }) => {
        const active = isActiveFilter(filter, "source", value);
        return <button
          key={value}
          type="button"
          className={active ? "is-active" : ""}
          aria-pressed={active}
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
          onClick={() => setFilter(active ? null : { kind: "category", value: name })}
        >{categoryLabel(name)}</button>;
      })}
    </div>
    {recent.length && !query ? <div className="palette-recent">
      <h4>最近</h4>
      <div>
        {recent.map((item) => <button
          key={item.id}
          type="button"
          className={`palette-chip${item.id === selectedItemId ? " is-active" : ""}`}
          title={`${item.name}（${item.id}）`}
          onClick={() => onSelect(item.id)}
        ><ItemIcon url={icons?.urlById.get(item.id)} />{item.name}</button>)}
      </div>
    </div> : null}
    <ul className="palette-list">
      {visible.slice(0, RESULT_LIMIT).map((item) => <li key={item.id}>
        <button
          type="button"
          className={`palette-row${item.id === selectedItemId ? " is-active" : ""}`}
          title={item.description || item.blueprint}
          onClick={() => onSelect(item.id)}
        >
          <ItemIcon url={icons?.urlById.get(item.id)} />
          <span className="palette-row-name">{item.name}</span>
          {item.connectItemId ? <Link2 size={11} className="palette-row-flag" aria-label="套件：需要放置两次" /> : null}
          {item.colorable ? <Sparkles size={11} className="palette-row-flag" aria-label="可涂装" /> : null}
          {drawable(item.id) ? null : <TriangleAlert size={11} className="palette-row-warn" aria-label="无模型，显示为占位块" />}
          <span className="palette-row-id">{item.id}</span>
        </button>
      </li>)}
    </ul>
    {visible.length === 0 ? <p className="editor-note">没有匹配的物品。</p> : null}
    {visible.length > RESULT_LIMIT ? <p className="editor-note">另有 {visible.length - RESULT_LIMIT} 项未显示，继续输入以缩小范围。</p> : null}
    {icons === null ? <p className="editor-note"><TriangleAlert size={12} aria-hidden="true" /> 图标库未加载，运行 python -m tools.map_baker icons 可显示官方图标。</p> : null}
  </div>;
}
