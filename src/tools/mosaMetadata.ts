/** Static rows used by the push-tower mode's module settings panel. */
// 中文：推塔模式模块面板使用的静态数据表——卡牌、角色与自定义属性。

export type MosaCardRarity = "blue" | "purple" | "gold";

// 中文：一张游戏卡牌的元数据：名称、描述模板、默认参数与价格。
export interface MosaCardMetadata {
  cardId: number;
  name: string;
  description: string;
  /** `DescParamLevel1`; the native settings page always previews level one. */
  descriptionParams: readonly number[];
  rarity: MosaCardRarity;
  defaultPrice: number;
}

/** `GameplayCard_Mosa`, build 808103 (2026-09-16), in CardId order. */
// 中文：卡牌静态表，按 CardId 升序排列。
export const MOSA_CARDS = [
  { cardId: 900001, name: "轻微之速", description: "移速+{0}%", descriptionParams: [5], rarity: "blue", defaultPrice: 300 },
  { cardId: 900002, name: "飘飞之速", description: "飘飞移速+{0}%", descriptionParams: [5], rarity: "purple", defaultPrice: 500 },
  { cardId: 900003, name: "爆头镜", description: "爆头系数+{0}%", descriptionParams: [25], rarity: "purple", defaultPrice: 500 },
  { cardId: 900004, name: "下肢镜", description: "下肢系数+{0}%", descriptionParams: [25], rarity: "purple", defaultPrice: 500 },
  { cardId: 900005, name: "枪械伤害提升", description: "主副武器伤害+{0}%", descriptionParams: [25], rarity: "purple", defaultPrice: 500 },
  { cardId: 900006, name: "射速提升", description: "主副武器射速+{0}%", descriptionParams: [25], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900007, name: "血量提升", description: "血量+{0}", descriptionParams: [150], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900008, name: "血量百分比提升", description: "血量x{0}%", descriptionParams: [120], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900009, name: "护甲值提升", description: "护甲+{0}", descriptionParams: [200], rarity: "purple", defaultPrice: 500 },
  { cardId: 900010, name: "护甲百分比提升", description: "护甲x{0}%", descriptionParams: [150], rarity: "purple", defaultPrice: 500 },
  { cardId: 900011, name: "跳跃力提升", description: "跳跃力+{0}%", descriptionParams: [25], rarity: "purple", defaultPrice: 500 },
  { cardId: 900012, name: "后备弹夹提升", description: "后备弹夹+{0}", descriptionParams: [100], rarity: "purple", defaultPrice: 500 },
  { cardId: 900013, name: "减伤重铠", description: "受伤降低{0}%", descriptionParams: [-10], rarity: "purple", defaultPrice: 500 },
  { cardId: 900014, name: "总伤害提升", description: "总伤害提升+{0}%", descriptionParams: [25], rarity: "purple", defaultPrice: 500 },
  { cardId: 900015, name: "开镜速度提升", description: "开镜速度+{0}%", descriptionParams: [25], rarity: "blue", defaultPrice: 300 },
  { cardId: 900016, name: "解锁觉醒1和2", description: "解锁觉醒1和2", descriptionParams: [25], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900017, name: "解锁觉醒1和3", description: "解锁觉醒1和3", descriptionParams: [25], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900018, name: "近战攻速提升", description: "近战武器攻速*{0}%", descriptionParams: [125], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900019, name: "灼烧面具", description: "造成伤害后每秒造成{0}%的烧伤，持续3s", descriptionParams: [1], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900020, name: "反击之甲", description: "受到主/副/近战武器伤害时，对伤害来源角色造成受伤{0}%的伤害", descriptionParams: [20], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900021, name: "威压装甲", description: "每秒对周围8m范围造成自己护甲生命总值{0}%的伤害", descriptionParams: [1], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900022, name: "破甲暴击", description: "主副武器攻击护甲时{0}%概率造成3倍伤害", descriptionParams: [10], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900023, name: "终极技能恢复", description: "终极技能每秒自动恢复{0}能量", descriptionParams: [10], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900024, name: "致残一击", description: "主副武器造伤造成{0}%减速，持续1s", descriptionParams: [-15], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900025, name: "撕裂天堂", description: "主副武器造伤,使其开镜切枪换弹速度{0}%，持续2s", descriptionParams: [-25], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900026, name: "零次元弹夹", description: "后备弹夹全部变成前置弹夹", descriptionParams: [25], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900027, name: "极限剂量", description: "每秒恢复生命值{0}", descriptionParams: [10], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900028, name: "复苏之甲", description: "每秒恢复护甲值{0}", descriptionParams: [10], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900029, name: "近战吸血", description: "近战武器造成伤害吸血+{0}%", descriptionParams: [5], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900030, name: "换弹速度", description: "换弹速度+{0}%", descriptionParams: [50], rarity: "blue", defaultPrice: 300 },
  { cardId: 900031, name: "近战高手", description: "提升近战武器伤害{0}%，枪械伤害降低此值一半", descriptionParams: [50], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900032, name: "金刚盾", description: "每{0}秒免疫下一次受到的伤害", descriptionParams: [20], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900033, name: "武空术", description: "大幅减少下坠速度", descriptionParams: [-9920], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900034, name: "名刀再起", description: "受到致命伤害时，立刻恢复{0}%的最大生命值和护甲,60秒或者出生点复活时重置", descriptionParams: [20], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900035, name: "霸王重铠", description: "根据自己护甲血量总值的{0}%转化成百分比伤害值", descriptionParams: [1], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900036, name: "秘法专精", description: "除了主/副/近战武器之外的伤害+{0}%", descriptionParams: [50], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900037, name: "背水一战", description: "每-1%护甲生命值总和，伤害+{0}%", descriptionParams: [2], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900038, name: "吸血枪", description: "主副武器射击可以回血{0}%", descriptionParams: [7], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900039, name: "断筋打击", description: "主副武器造伤时，使其近战武器攻速*{0}%，持续3s", descriptionParams: [80], rarity: "blue", defaultPrice: 300 },
  { cardId: 900040, name: "蹒跚打击", description: "近战武器造伤时，使其枪械射速{0}%，持续3s", descriptionParams: [-25], rarity: "blue", defaultPrice: 300 },
  { cardId: 900041, name: "重伤打击", description: "主副武器造伤时，使其治疗系数减少{0}%，持续3s", descriptionParams: [30], rarity: "blue", defaultPrice: 300 },
  { cardId: 900042, name: "治愈专精", description: "护甲生命的治疗系数提升{0}%", descriptionParams: [45], rarity: "gold", defaultPrice: 1000 },
  { cardId: 900043, name: "后座减少", description: "后坐力{0}%", descriptionParams: [-50], rarity: "blue", defaultPrice: 300 },
  // 900044 has localized text, but no shipped GameplayCard_Mosa row.
  { cardId: 900045, name: "背刺高手", description: "对敌人的背后使用主/副/近战攻击，额外造成{0}%伤害", descriptionParams: [50], rarity: "gold", defaultPrice: 1000 },
] as const satisfies readonly MosaCardMetadata[];

/** Mirror the game's level-one card preview, with at most one decimal place. */
// 中文：把描述中的 {n} 占位符替换为一级参数值。
export function formatMosaCardDescription(card: MosaCardMetadata): string {
  let nextImplicitIndex = 0;
  return card.description.replace(/\{\s*(\d*)\s*\}/g, (placeholder, explicitIndex: string) => {
    const index = explicitIndex ? Number(explicitIndex) : nextImplicitIndex++;
    const value = card.descriptionParams[index];
    if (value === undefined || !Number.isFinite(value)) return placeholder;
    return String(Number(value.toFixed(1)));
  });
}

// 中文：MOSA 角色下拉列表使用的角色元数据。
export interface MosaRoleMetadata {
  roleId: number;
  name: string;
}

/** `RoleProfile.NameCn` values used by the native MOSA role selector. */
// 中文：原生 MOSA 角色选择器可选的角色列表。
export const MOSA_ROLES = [
  { roleId: 101, name: "米雪儿·李" },
  { roleId: 105, name: "奥黛丽" },
  { roleId: 107, name: "玛德蕾娜" },
  { roleId: 108, name: "信" },
  { roleId: 109, name: "令" },
  { roleId: 110, name: "白墨" },
  { roleId: 112, name: "绯莎" },
  { roleId: 115, name: "芙拉薇娅" },
  { roleId: 119, name: "艾卡" },
  { roleId: 120, name: "珐格兰丝" },
  { roleId: 121, name: "忧雾" },
  { roleId: 122, name: "玛拉" },
  { roleId: 123, name: "蕾欧娜" },
  { roleId: 124, name: "心夏" },
  { roleId: 125, name: "千代" },
  { roleId: 126, name: "诺诺" },
  { roleId: 128, name: "拉薇" },
  { roleId: 130, name: "汐" },
  { roleId: 131, name: "伊薇特" },
  { roleId: 132, name: "明" },
  { roleId: 133, name: "梅瑞狄斯" },
  { roleId: 137, name: "香奈美" },
  { roleId: 146, name: "星绘" },
  { roleId: 205, name: "加拉蒂亚" },
] as const satisfies readonly MosaRoleMetadata[];

export const MOSA_ROLE_BY_ID: ReadonlyMap<number, MosaRoleMetadata> = new Map(
  MOSA_ROLES.map((role) => [role.roleId, role]),
);

export function formatMosaRoleLabel(roleId: number): string {
  return `${MOSA_ROLE_BY_ID.get(roleId)?.name ?? "未知角色"}（ID ${roleId}）`;
}

export type MosaAttributeType = 2 | 4;

// 中文：自定义属性的元数据：存储值 = 显示值 × conversionRate。
export interface MosaAttributeMetadata {
  id: number;
  name: string;
  label: string;
  /** 2 is 收入设置; 4 is 通用设置. */
  attrType: MosaAttributeType;
  /** Stored value = shown value * conversionRate. */
  conversionRate: number;
  /** Default in the stored form used by the setting actor. */
  default: number;
  /** Recommended bounds and editing step, in shown units. */
  min: number;
  max: number;
  step: number;
}

/** `MosaCustomAttribute`, in attribute ID order. */
// 中文：推塔模式可配置的属性表，按属性 ID 升序排列。
export const MOSA_ATTRIBUTES = [
  { id: 1, name: "InitialGold", label: "初始经济", attrType: 2, conversionRate: 1, default: 500, min: 0, max: 10000, step: 50 },
  { id: 2, name: "PassiveIncomeGold", label: "每秒被动收入", attrType: 2, conversionRate: 1, default: 1, min: 0, max: 20, step: 1 },
  { id: 3, name: "FirstBloodGold", label: "一血奖励", attrType: 2, conversionRate: 1, default: 200, min: 0, max: 2000, step: 50 },
  { id: 4, name: "HeroKillGold", label: "击杀角色基础奖励", attrType: 2, conversionRate: 1, default: 200, min: 0, max: 2000, step: 50 },
  { id: 5, name: "AssistGold", label: "助攻角色系数Z（助攻经济=击杀角色经济*Z）", attrType: 2, conversionRate: 0.01, default: 0.33, min: 0, max: 100, step: 1 },
  { id: 7, name: "TowerKillGold", label: "击杀防御塔奖励", attrType: 2, conversionRate: 1, default: 250, min: 0, max: 2000, step: 50 },
  { id: 8, name: "TowerAssistGold", label: "击杀防御塔全队其他人分成", attrType: 2, conversionRate: 1, default: 200, min: 0, max: 2000, step: 50 },
  { id: 9, name: "RespawnDelay", label: "复活时长参数X设置（复活时长：X+游戏对局时长/Y）", attrType: 4, conversionRate: 1, default: 10, min: 1, max: 70, step: 5 },
  { id: 10, name: "RespawnFactor", label: "复活时长参数Y设置（复活时长：X+游戏对局时长/Y）", attrType: 4, conversionRate: 1, default: 10, min: 1, max: 60, step: 1 },
  { id: 11, name: "RefundFactor", label: "退款系数A（出售卡牌的经济=卡牌总价值*A）", attrType: 2, conversionRate: 0.01, default: 0.8, min: 0, max: 100, step: 1 },
  { id: 12, name: "HeroKillExpDivisor", label: "击杀角色获得的经验分母M（击杀角色经验=此角色当前等级所需经验/M）", attrType: 4, conversionRate: 1, default: 2, min: 1, max: 10, step: 1 },
  { id: 13, name: "AssistExpRatio", label: "助攻角色经验分母D（助攻经验=击杀经验/D）", attrType: 4, conversionRate: 1, default: 2, min: 1, max: 10, step: 1 },
  { id: 15, name: "TowerExpCoeff", label: "B值：击杀防御塔全队经验=B*【防御塔血量/自己血量*C】", attrType: 4, conversionRate: 1, default: 100, min: 0, max: 1000, step: 10 },
  { id: 16, name: "TowerExpHPDivisor", label: "C值：击杀防御塔全队经验=B*【防御塔血量/自己血量*C】", attrType: 4, conversionRate: 1, default: 30, min: 10, max: 100, step: 10 },
] as const satisfies readonly MosaAttributeMetadata[];

export const MOSA_CARD_BY_ID: ReadonlyMap<number, MosaCardMetadata> = new Map(
  MOSA_CARDS.map((card) => [card.cardId, card]),
);

export const MOSA_ATTRIBUTE_BY_ID: ReadonlyMap<number, MosaAttributeMetadata> = new Map(
  MOSA_ATTRIBUTES.map((attribute) => [attribute.id, attribute]),
);
