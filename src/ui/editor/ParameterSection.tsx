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

import { Minus, Plus } from "lucide-react";
import type { ItemAttribute } from "../../api/contracts";

interface ParameterSectionProps {
  /** The attribute IDs this item exposes, in record order. */
  customProperty: readonly number[];
  attributeFor(id: number): ItemAttribute | null;
  /** The stored values, one per entry in `customProperty`. */
  values: readonly number[];
  /** How many actors these values are about, for the heading. */
  actorCount: number;
  onChange(values: number[]): void;
}

/**
 * Round a shown value onto the attribute's own grid, then clamp it.
 *
 * The order matters and is the game's: `UGCCustomParamItem` rounds to the step
 * first and clamps second, so a value nudged past the maximum lands *on* the
 * maximum rather than on the last multiple of the step below it.
 */
export function snapShown(attribute: ItemAttribute, shown: number): number {
  const step = attribute.step > 0 ? attribute.step : 1;
  const rounded = Math.round(shown / step) * step;
  const clamped = Math.min(Math.max(rounded, attribute.min), attribute.max);
  // A step of 0.1 makes floats like 0.30000000000000004; the panel shows the
  // value and the file stores it, so both want the number a person typed.
  return Number(clamped.toFixed(6));
}

/** Stored is shown times the rate, which is what the game writes back. */
export function storedOf(attribute: ItemAttribute, shown: number): number {
  return Number((snapShown(attribute, shown) * attribute.conversionRate).toPrecision(12));
}

/** And shown is stored divided by it -- the panel never sees the stored form. */
export function shownOf(attribute: ItemAttribute, stored: number): number {
  const rate = attribute.conversionRate || 1;
  return snapShown(attribute, stored / rate);
}

export function ParameterSection(props: ParameterSectionProps) {
  const { customProperty, attributeFor, values } = props;
  if (customProperty.length === 0) return null;

  const set = (slot: number, shown: number, attribute: ItemAttribute): void => {
    // The whole array every time: the file stores it as one array whose length
    // is a property of the item, so a partial write has nothing to be partial
    // against. Missing slots fall back to the attribute's own default.
    const next = customProperty.map((id, index) => {
      if (index === slot) return storedOf(attribute, shown);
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
      const shown = shownOf(attribute, values[slot] ?? attribute.default);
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
              disabled={shown <= attribute.min}
              onClick={() => set(slot, shown - attribute.step, attribute)}
            ><Minus size={13} /></button>
            <input
              id={`param-${slot}`}
              className="setting-number"
              type="number"
              min={attribute.min}
              max={attribute.max}
              step={attribute.step}
              value={shown}
              onChange={(event) => {
                const typed = Number(event.target.value);
                if (Number.isFinite(typed)) set(slot, typed, attribute);
              }}
            />
            <button
              type="button"
              className="secondary-command"
              title={`加 ${attribute.step}`}
              disabled={shown >= attribute.max}
              onClick={() => set(slot, shown + attribute.step, attribute)}
            ><Plus size={13} /></button>
            <span className="param-range">{attribute.min} ~ {attribute.max}</span>
          </div>}
      </div>;
    })}
  </section>;
}
