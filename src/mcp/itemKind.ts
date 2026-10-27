// 中文：物品的搭建分类——决定 AI 能不能拿它当体素方块用。

/**
 * How a catalog item may be used when building.
 *
 * - `voxel` — a plain 1x1 grid block that tiles cleanly in any direction.
 * - `component` — a decoration with its own footprint, facing or scale.
 * - `functional` — a gameplay prefab: spawn point, trigger, door, zone.
 */
export type ItemBuildKind = "voxel" | "component" | "functional";

/**
 * The items that genuinely behave as one-cell building voxels.
 *
 * The cooked catalog carries no footprint data — `blueprint` is an asset path, not a
 * bounding box — so this list is curated by inspection. It is deliberately fail-closed:
 * anything not named here reports as `component`, which is what the MCP brief tells the
 * model to leave alone unless the user asked for it by name. Extend the list only after
 * looking at an item in the editor and confirming it fills exactly one cell and has no
 * orientation of its own.
 */
const VOXEL_ITEM_IDS = new Set([
  // BaseAtom: the game's own cube blocks.
  1, // 结构金属块
  2, // 木质模块
  4, // 可贴墙模块
  11, // 空气墙
  29, // 可贴墙金属模块
  37, // 可贴墙砂浆模块
  45, // 可贴墙岩石模块
  // DecorationPrefab: architectural surface tiles that still fill one cell.
  30, // 槽板墙
  35, // 石砖墙
  41, // 红瓦屋顶
  46, // 砂岩砖墙
  60, // 半砖
  63, // 玻璃块
  71, // 实验室屋顶
  121, // 积雪块
  122, // 冰雕砖墙
  126, // 冰雪屋顶
  133, // 积雪半砖
]);

/** Gameplay markers, triggers and pickups: placed to make a mode work, never as geometry. */
const FUNCTIONAL_ITEM_IDS = new Set([
  // BaseAtom volumes and rules.
  5, // 禁弦块
  6, // 打滑块
  10, // 伤害区
  59, // 低重力块
  87, // 必杀区域
  138, // 回血区域
  139, // 回甲区域
  151, // 隐身区域
  158, // 弹药补充区域
  // FunctionPrefab markers, triggers and pickups.
  12, // 爆破包
  13, // 出生点守方
  14, // 出生点攻方
  15, // 爆破包点A
  16, // 准备阶段阻断墙
  18, // 开关门
  20, // 爆破包点B
  21, // 爆破包点C
  76, // 近战武器掉落点
  90, // 超弦体撤离点
  114, // 追击超弦体补给箱
  115, // 追击晶源体晶粹
  152, // 跑酷终点
  156, // 阵营水晶
  157, // 红阵营水晶
  159, // 商店模块
  199, // 防御塔
  200, // 防御塔
  301, // 超弦体补给箱
  302, // 晶源体晶粹
]);

/** Whole categories that exist to drive gameplay, never to make geometry. */
const FUNCTIONAL_CATEGORIES = new Set(["ConnectPrefab"]);

// 中文：按 id 与类别判定物品的搭建分类。
export function itemBuildKind(item: { id: number; category: string }): ItemBuildKind {
  if (FUNCTIONAL_CATEGORIES.has(item.category) || FUNCTIONAL_ITEM_IDS.has(item.id)) {
    return "functional";
  }
  return VOXEL_ITEM_IDS.has(item.id) ? "voxel" : "component";
}
