/**
 * Which blocks a generator may paint on, and what dye they take.
 *
 * The paint model is a property of the *block*, not of the picture or the model
 * being built out of it, so both generators ask the same question and read the
 * same answer out of `paintBlockStore` -- base colours the game shipped, masks
 * that were measured by hand, and whatever the user has since corrected.
 *
 * What differs between callers is only whether the item is a choice at all: a
 * generator whose placement maths encodes one item's geometry has nothing to
 * pick, which is what `fixedItem` says.
 */

// 中文：颜料方块设置：选择可染色方块、编辑底色/遮罩，供两个生成器共用。
import { useCallback, useMemo, type ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import type { ItemLookup } from "../../api/loadItemCatalog";
import { usePaintBlockStore } from "../../state/paintBlockStore";
import { fallbackNameFor, isMeasured, recommendedItemIds } from "../../tools/imageMap/paintBlocks";
import { clamp01, clampByte, type PaintBlockSurface, type PaintCandidate, type Rgb, type ToneMapping } from "../../tools/imageMap/paintFormula";

export const TONE_LABELS: Record<ToneMapping, string> = {
  clip: "裁剪：可染范围内精确，范围外压到边界",
  fit: "压缩：整体缩进可染范围，保留明暗对比",
};

export function hexOf(rgb: Rgb): string {
  return `#${rgb.map((channel) => clampByte(channel).toString(16).padStart(2, "0")).join("")}`;
}

export function rgbOf(hex: string): Rgb {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return [255, 255, 255];
  const value = Number.parseInt(match[1], 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/**
 * Read a block's surface, reactively.
 *
 * Both slices have to be subscribed to: an override can change while the dialog
 * is open, and the game's own base colours arrive asynchronously with the baked
 * texture library.
 */
export function useSurfaceReader(): (itemId: number) => PaintBlockSurface {
  const overrides = usePaintBlockStore((state) => state.overrides);
  const baseColors = usePaintBlockStore((state) => state.baseColors);
  const defaultFor = usePaintBlockStore((state) => state.defaultFor);
  return useCallback(
    (itemId: number) => overrides[itemId] ?? defaultFor(itemId),
    // `baseColors` is not read directly; it is what `defaultFor` answers from.
    [baseColors, defaultFor, overrides],
  );
}

/**
 * The blocks one unit of output may be made of, in preference order.
 *
 * One entry unless auto-pick is on, in which case every pooled block is a
 * candidate and each unit takes whichever reproduces its colour best. The
 * chosen block is what varies; the dye is still solved per unit either way.
 *
 * `key` is a stable dependency for a solve effect: the array itself is new on
 * every render, so depending on it would re-solve forever.
 */
// 中文：key 作为求解副作用的稳定依赖，避免每次渲染重算。
export function usePaintPalette(itemId: number, picking: boolean, pool: readonly number[]): {
  palette: PaintCandidate[];
  key: string;
  surfaceOf(id: number): PaintBlockSurface;
} {
  const surfaceOf = useSurfaceReader();
  const palette = useMemo(
    () => (picking ? [...pool] : [itemId]).map((id) => ({ itemId: id, surface: surfaceOf(id) })),
    [itemId, picking, pool, surfaceOf],
  );
  const key = palette
    .map((entry) => `${entry.itemId}:${entry.surface.base.join(",")}:${entry.surface.mask}`)
    .join("|");
  return { palette, key, surfaceOf };
}

/** Every paintable item, recommended ones first, named from the catalog. */
export function usePaintableItems(itemCatalog: ItemLookup | null): { id: number; name: string; recommended: boolean; measured: boolean }[] {
  return useMemo(() => {
    const preferred = recommendedItemIds();
    const catalogIds = itemCatalog?.paintableItemIds ?? [];
    const ids = [...new Set([...preferred, ...catalogIds])];
    return ids.map((id) => ({
      id,
      name: itemCatalog?.byId.get(id)?.name || fallbackNameFor(id),
      recommended: preferred.includes(id),
      measured: isMeasured(id),
    })).sort((a, b) => Number(b.recommended) - Number(a.recommended) || a.id - b.id);
  }, [itemCatalog]);
}

interface PaintBlockSectionProps {
  /** Prefix for the field ids, so two dialogs never collide. */
  fieldId: string;
  itemCatalog: ItemLookup | null;
  /** The item whose surface the colour and mask controls are editing. */
  itemId: number;
  onItemId(itemId: number): void;
  /** Set when the caller's placement maths is tied to one item's geometry. */
  fixedItem: { name: string; note: string } | null;
  autoBlock: boolean;
  onAutoBlock(value: boolean): void;
  pool: number[];
  onPool(pool: number[]): void;
  mapping: ToneMapping;
  onMapping(mapping: ToneMapping): void;
  /** What one unit of output is called, for the auto-pick copy. */
  unitName: string;
  /** Optional generator-specific geometry allow-list. */
  allowedItemIds?: readonly number[];
  /** A caveat only one caller has, shown under the formula. */
  children?: ReactNode;
}

export function PaintBlockSection(props: PaintBlockSectionProps) {
  const { fieldId, itemId, fixedItem } = props;
  const overrides = usePaintBlockStore((state) => state.overrides);
  const setSurfaceOverride = usePaintBlockStore((state) => state.setSurface);
  const clearSurfaceOverride = usePaintBlockStore((state) => state.clearSurface);
  const baseSource = usePaintBlockStore((state) => state.baseSource);
  const surfaceOf = useSurfaceReader();
  const allPaintableItems = usePaintableItems(props.itemCatalog);
  const paintableItems = props.allowedItemIds
    ? [
      ...allPaintableItems.filter((item) => props.allowedItemIds?.includes(item.id)),
      ...props.allowedItemIds
        .filter((id) => !allPaintableItems.some((item) => item.id === id))
        .map((id) => ({
          id,
          name: props.itemCatalog?.byId.get(id)?.name || fallbackNameFor(id),
          recommended: false,
          measured: isMeasured(id),
        })),
    ]
    : allPaintableItems;
  const noSelectableItem = fixedItem === null && paintableItems.length === 0;
  const surface = surfaceOf(itemId);
  const overridden = overrides[itemId] !== undefined;
  const picking = props.autoBlock && fixedItem === null;
  const blockName = props.itemCatalog?.byId.get(itemId)?.name || fallbackNameFor(itemId);
  const measuredBase = baseSource(itemId) !== "assumed";

  const patchSurface = useCallback((patch: Partial<PaintBlockSurface>) => {
    setSurfaceOverride(itemId, { ...surface, ...patch });
  }, [itemId, setSurfaceOverride, surface]);

  return <section className="settings-section">
    <h3>方块与色差</h3>
    <p className="settings-note">
      游戏里看到的是 <span className="mono">底色 × [(1−M) + M × (输入颜色/255)^½]</span>。
      M 是材质遮罩，代表这种方块有多少比例能被染上色；工具按它反解出该填的染色值。
    </p>
    {props.children}
    {fixedItem
      ? <div className="setting-row">
        <div className="setting-copy"><label>方块</label><small>{fixedItem.note}</small></div>
        <div className="setting-control"><span className="setting-value">{fixedItem.name}</span></div>
      </div>
      : <>
        <div className="setting-row">
          <div className="setting-copy"><label htmlFor={`${fieldId}-auto`}>自动选块</label><small>逐{props.unitName}挑选最还原原色彩的方块。单块方块只能染出「底色×(1−M) 到 底色」之间的颜色，多种方块合起来的色域是它们的并集。</small></div>
          <div className="setting-control">
            <input id={`${fieldId}-auto`} className="setting-checkbox" type="checkbox" checked={props.autoBlock} disabled={noSelectableItem} onChange={(event) => props.onAutoBlock(event.target.checked)} />
          </div>
        </div>
        {picking
          ? <div className="setting-row setting-row--stacked">
            <div className="setting-copy">
              <label>候选方块（{props.pool.length}）</label>
              <small>{props.allowedItemIds
                ? "勾选参与逐体素选色的构件，点名称可编辑底色与遮罩；同样能还原时优先靠前。模型工具只列出已验证外形与枢轴的方块和斜坡。"
                : "勾选参与挑选的方块，点名称可编辑它的底色与遮罩。同样能还原时优先靠前的；★ 表示遮罩已经实测。"}</small>
            </div>
            <ul className="block-pool">
              {paintableItems.map((item) => {
                const included = props.pool.includes(item.id);
                const entry = surfaceOf(item.id);
                return <li key={item.id} className={`block-pool-row${item.id === itemId ? " is-editing" : ""}`}>
                  <input
                    type="checkbox"
                    className="setting-checkbox"
                    checked={included}
                    aria-label={`把 ${item.name} 加入候选`}
                    onChange={(event) => props.onPool(event.target.checked
                      ? [...props.pool, item.id].sort((a, b) => a - b)
                      : props.pool.filter((id) => id !== item.id))}
                  />
                  <button type="button" className="block-pool-name" onClick={() => props.onItemId(item.id)}>
                    <span className="swatch" style={{ background: hexOf(entry.base) }} aria-hidden="true" />
                    {item.recommended ? "★ " : ""}{item.name}
                  </button>
                  <span className="block-pool-mask mono">{(entry.mask * 100).toFixed(0)}%</span>
                </li>;
              })}
            </ul>
          </div>
          : <div className="setting-row">
            <div className="setting-copy"><label htmlFor={`${fieldId}-item`}>方块</label><small>{isMeasured(itemId) ? "遮罩已实测" : "遮罩未实测，按完全可染处理，请自行校准"}</small></div>
            <div className="setting-control">
              <select id={`${fieldId}-item`} className="setting-select" value={noSelectableItem ? "" : itemId} disabled={noSelectableItem} onChange={(event) => props.onItemId(Number(event.target.value))}>
                {noSelectableItem ? <option value="">没有目录确认可用的模型方块</option> : paintableItems.map((item) => <option key={item.id} value={item.id}>
                  {item.measured ? "★ " : ""}{item.name}（{item.id}）
                </option>)}
              </select>
            </div>
          </div>}
      </>}
    <div className="setting-row">
      <div className="setting-copy">
        <label htmlFor={`${fieldId}-base`}>底色{picking ? `（${blockName}）` : ""}</label>
        <small>{measuredBase ? "方块自身贴图的平均色，未染色时的本色。" : "缺少烘焙贴图库，暂按白色处理，可自行填入。"}</small>
      </div>
      <div className="setting-control">
        <input id={`${fieldId}-base`} className="setting-color" type="color" value={hexOf(surface.base)} onChange={(event) => patchSurface({ base: rgbOf(event.target.value) })} />
        <span className="setting-value mono">{hexOf(surface.base)}</span>
      </div>
    </div>
    <div className="setting-row">
      <div className="setting-copy">
        <label htmlFor={`${fieldId}-mask`}>材质遮罩 M{picking ? `（${blockName}）` : ""}</label>
        <small>100% 为完全可染；雪块约 48%，即永远保留 52% 本色。</small>
      </div>
      <div className="setting-control">
        <input id={`${fieldId}-mask`} type="range" min={0} max={100} step={0.5} value={surface.mask * 100} onChange={(event) => patchSurface({ mask: clamp01(event.target.valueAsNumber / 100) })} />
        <output className="setting-value" htmlFor={`${fieldId}-mask`}>{(surface.mask * 100).toFixed(1)}%</output>
      </div>
    </div>
    <div className="setting-row">
      <div className="setting-copy"><label htmlFor={`${fieldId}-tone`}>超出色域时</label><small>{TONE_LABELS[props.mapping]}</small></div>
      <div className="setting-control">
        <select id={`${fieldId}-tone`} className="setting-select" value={props.mapping} onChange={(event) => props.onMapping(event.target.value as ToneMapping)}>
          <option value="clip">裁剪</option>
          <option value="fit">压缩到可染范围</option>
        </select>
      </div>
    </div>
    {overridden ? <div className="settings-actions">
      <button className="secondary-command" type="button" onClick={() => clearSurfaceOverride(itemId)}>
        <RotateCcw size={14} />{measuredBase ? "还原参数" : "还原该方块的内置参数"}
      </button>
    </div> : null}
  </section>;
}
