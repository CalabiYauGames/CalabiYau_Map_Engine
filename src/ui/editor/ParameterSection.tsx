/**
 * The gameplay values an item exposes -- the game's own "press G" panel.
 *
 * 可摧毁方块 has a 血量, 防御塔 has seven of them, 伤害区 a 火伤害系数. They are
 * ordinary floats in the actor's record after the dye, but they are *not*
 * interchangeable numbers: each one has a range, a granularity, and a
 * `ConversionRate` that separates what is stored from what is shown. A 攻击范围
 * of 3 is stored as 3000; a 每波小兵攻击提升系数 of 4 is stored as 0.4. Editing
 * them as raw floats would be a trap, so this renders the same controls the
 * game does, off the same table (`items-v1.json`'s `attributes`).
 *
 * Two shapes, from the attribute's `kind`: a number with + / - for a scalar,
 * and one button per value for a choice, labelled with the game's own strings
 * ("坎：禁弦", "上波全死亡才刷新"). `UGCCustomParamItem.lua` draws exactly this
 * pair, switching on the same column.
 */

// 中文：物件玩法参数面板：按属性表显示范围/步长，并处理显示值与存储值换算。
import { Minus, Plus } from "lucide-react";
import type { ItemAttribute } from "../../api/contracts";
import { CommittedNumberInput } from "./CommittedNumberInput";

interface ParameterSectionProps {
  /** ItemID is needed because only the two minion spawners relax their ranges. */
  itemId: number;
  /** The attribute IDs this item exposes, in record order. */
  customProperty: readonly number[];
  attributeFor(id: number): ItemAttribute | null;
  /** The stored values, one per entry in `customProperty`. */
  values: readonly number[];
  /** How many actors these values are about, for the heading. */
  actorCount: number;
  onChange(values: number[]): void;
}

/** Actor custom parameters are serialized as IEEE-754 single-precision floats. */
export const FLOAT32_MAX = 3.4028234663852886e38;

interface ParameterBounds {
  min: number;
  max: number;
  recommended: boolean;
}

function hasRelaxedMinionRange(itemId: number | undefined, attribute: ItemAttribute): boolean {
  return (itemId === 140 || itemId === 142)
    && attribute.kind === 1
    && attribute.options.length === 0;
}

/**
 * Min/max in the item table remain recommendations for minion spawner numbers.
 * The real hard bound is the finite float32 range after applying ConversionRate.
 */
export function parameterBounds(attribute: ItemAttribute, itemId?: number): ParameterBounds {
  // 中文：刷兵物件的上下限仅为推荐值，真正硬上限是 float32 可表示范围。
  if (!hasRelaxedMinionRange(itemId, attribute)) {
    return { min: attribute.min, max: attribute.max, recommended: false };
  }
  const rate = Number.isFinite(attribute.conversionRate) && attribute.conversionRate !== 0
    ? Math.abs(attribute.conversionRate)
    : 1;
  const hardMax = Math.min(Number.MAX_VALUE, FLOAT32_MAX / rate);
  return { min: -hardMax, max: hardMax, recommended: true };
}

export function isFiniteFloat32(value: number): boolean {
  return Number.isFinite(value) && Number.isFinite(Math.fround(value));
}

/**
 * Round a shown value onto the attribute's own grid, then clamp it.
 *
 * The order matters and is the game's: `UGCCustomParamItem` rounds to the step
 * first and clamps second, so a value nudged past the maximum lands *on* the
 * maximum rather than on the last multiple of the step below it.
 */
export function snapShown(attribute: ItemAttribute, shown: number, itemId?: number): number {
  const step = attribute.step > 0 ? attribute.step : 1;
  const rounded = Math.round(shown / step) * step;
  const bounds = parameterBounds(attribute, itemId);
  const clamped = Math.min(Math.max(rounded, bounds.min), bounds.max);
  // A step of 0.1 makes floats like 0.30000000000000004; the panel shows the
  // value and the file stores it, so both want the number a person typed.
  return Number(clamped.toFixed(6));
}

/** Stored is shown times the rate, which is what the game writes back. */
// 中文：存储值 = 显示值 × ConversionRate，写回文件时用这个值。
export function storedOf(attribute: ItemAttribute, shown: number, itemId?: number): number {
  const stored = snapShown(attribute, shown, itemId) * attribute.conversionRate;
  const concise = Number(stored.toPrecision(12));
  if (!hasRelaxedMinionRange(itemId, attribute)) return concise;

  // Decimal cleanup can round FLOAT32_MAX slightly upward. Clamp after cleanup
  // so the Rust writer's f64 -> f32 conversion can never produce infinity.
  return Math.min(Math.max(concise, -FLOAT32_MAX), FLOAT32_MAX);
}

/** And shown is stored divided by it -- the panel never sees the stored form. */
export function shownOf(attribute: ItemAttribute, stored: number, itemId?: number): number {
  const rate = attribute.conversionRate || 1;
  return snapShown(attribute, stored / rate, itemId);
}

export function ParameterSection(props: ParameterSectionProps) {
  const { customProperty, attributeFor, values } = props;
  if (customProperty.length === 0) return null;

  const set = (slot: number, shown: number, attribute: ItemAttribute): void => {
    // The whole array every time: the file stores it as one array whose length
    // is a property of the item, so a partial write has nothing to be partial
    // against. Missing slots fall back to the attribute's own default.
    const next = customProperty.map((id, index) => {
      if (index === slot) return storedOf(attribute, shown, props.itemId);
      const known = values[index];
      return known === undefined ? attributeFor(id)?.default ?? 0 : known;
    });
    props.onChange(next);
  };

  return <section className="inspector-section">
    <h3>参数{props.actorCount > 1 ? ` · ${props.actorCount} 个` : ""}</h3>
    {customProperty.map((id, slot) => {
      const attribute = attributeFor(id);
      if (!attribute) {
        // Only reachable with a stale catalog, and worth saying: the value is
        // still written, it just cannot be labelled or bounded.
        return <p key={`${id}-${slot}`} className="editor-note">属性 {id} 不在物品表里，请重新运行 map_baker items。</p>;
      }
      const shown = shownOf(attribute, values[slot] ?? attribute.default, props.itemId);
      const bounds = parameterBounds(attribute, props.itemId);
      return <div key={`${id}-${slot}`} className="editor-field">
        <label htmlFor={`param-${slot}`}>{attribute.description || attribute.name || `属性 ${id}`}</label>
        {attribute.options.length > 0
          ? <div className="editor-field-control param-choices">
            {attribute.options.map((option) => <button
              key={option.value}
              type="button"
              className={`param-choice${option.value === shown ? " is-active" : ""}`}
              onClick={() => set(slot, option.value, attribute)}
            >{option.label}</button>)}
          </div>
          : <div className="editor-field-control param-scalar">
            <button
              type="button"
              className="secondary-command"
              title={`减 ${attribute.step}`}
              disabled={shown <= bounds.min}
              onClick={() => set(slot, shown - attribute.step, attribute)}
            ><Minus size={13} /></button>
            <CommittedNumberInput
              id={`param-${slot}`}
              className="setting-number"
              min={bounds.min}
              max={bounds.max}
              step={attribute.step}
              value={shown}
              onCommit={(typed) => set(slot, typed, attribute)}
            />
            <button
              type="button"
              className="secondary-command"
              title={`加 ${attribute.step}`}
              disabled={shown >= bounds.max}
              onClick={() => set(slot, shown + attribute.step, attribute)}
            ><Plus size={13} /></button>
            <span className="param-range">{bounds.recommended ? "推荐范围：" : ""}{attribute.min} ~ {attribute.max}</span>
          </div>}
      </div>;
    })}
  </section>;
}
