// 中文：按部件缩放因子解析（如防御塔攻击范围圈的参数控制）。

/**
 * How big a part of a prefab is, when the actor's own parameters decide.
 *
 * One item does this: 防御塔 hangs its `FX_PaoTai_AttackRange` particle system
 * under a `CyUGCTransformScene` whose `UGCCustomParamScaleName` is
 * `TurretAttackRange` and whose `ScaleRatio` is 0.001, so the component -- and
 * everything under it -- is drawn at `stored * 0.001`. The sphere is baked at a
 * radius of ten scene metres, which is `1000 * 0.001`, i.e. the ring is exactly
 * the distance the tower shoots. Drawn at a constant it is worse than absent: a
 * ring that always says ten metres is a readout stating a number the actor was
 * not configured with.
 *
 * The tower body hangs off the native root instead, so it keeps its size --
 * which is why this matches on the *component* rather than on the item.
 */

import type { ItemCatalogEntry, ItemParamScale } from "../../api/contracts";

/** One item's rule, reduced to what the render loop has to ask. */
// 中文：单个物品的缩放规则：参数槽位、倍率与适用组件。
export interface PartScaleRule {
  /** Index into the actor's parameter tail, i.e. into `customProperty`. */
  slot: number;
  ratio: number;
  /** Component templates whose parts scale; an emitter reads as `name/emitter`. */
  components: readonly string[];
}

// 中文：从物品目录条目提取缩放规则，无规则时返回 null。
export function partScaleRuleOf(item: ItemCatalogEntry | undefined): PartScaleRule | null {
  const scale: ItemParamScale | null | undefined = item?.paramScale;
  if (!item || !scale || !Number.isFinite(scale.ratio) || scale.ratio <= 0) return null;
  const slot = item.customProperty.indexOf(scale.attributeId);
  // A Blueprint naming an attribute the item does not expose has nothing to
  // read: better one honest constant than a value taken from the wrong slot.
  if (slot < 0 || !Array.isArray(scale.components) || scale.components.length === 0) return null;
  return { slot, ratio: scale.ratio, components: scale.components };
}

/**
 * Whether this part sits under the scaling component.
 *
 * A particle emitter's part is named `Template/emitter`, so the match is the
 * template itself or anything below it -- not a prefix test, which would also
 * catch a second component whose name merely starts the same way.
 */
// 中文：判断某部件是否位于缩放组件之下（含子级）。
export function partScales(rule: PartScaleRule, component: string | undefined): boolean {
  if (!component) return false;
  return rule.components.some((name) => component === name || component.startsWith(`${name}/`));
}

/**
 * The factor for one actor, or 1 when its parameters do not say.
 *
 * Falls back rather than refuses: an actor written before the panel existed, or
 * by a tool that stopped at the dye, still draws something -- the same size the
 * game gives an unconfigured one, since the default stored value times the
 * ratio is 1.
 */
// 中文：读取参数值并乘以倍率得到缩放系数；参数缺失时回退为 1。
export function partScaleOf(rule: PartScaleRule, params: readonly number[] | undefined): number {
  const stored = params?.[rule.slot];
  if (!Number.isFinite(stored)) return 1;
  const factor = (stored as number) * rule.ratio;
  return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

/**
 * The resolver `ActorBatch` calls: item and record in, scale out.
 *
 * Built once per scene rather than per instance, and null when nothing in the
 * map scales -- which is every map without a 防御塔 in it, so the batch's inner
 * loop keeps its old shape for all of them.
 */
export type PartScaleResolver = (itemId: number, recordIndex: number, component: string | undefined) => number;

// 中文：构建全局缩放解析器；无任何缩放物品时返回 null 以省去热路径开销。
export function partScaleResolver(
  itemById: ReadonlyMap<number, ItemCatalogEntry> | null,
  paramsOf: (recordIndex: number) => readonly number[] | undefined,
): PartScaleResolver | null {
  if (!itemById) return null;
  const rules = new Map<number, PartScaleRule>();
  for (const [id, item] of itemById) {
    const rule = partScaleRuleOf(item);
    if (rule) rules.set(id, rule);
  }
  if (rules.size === 0) return null;
  return (itemId, recordIndex, component) => {
    const rule = rules.get(itemId);
    if (!rule || !partScales(rule, component)) return 1;
    return partScaleOf(rule, paramsOf(recordIndex));
  };
}
