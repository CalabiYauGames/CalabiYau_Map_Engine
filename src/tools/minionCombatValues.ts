// 中文：小兵战斗数值——模板属性、模式曲线与按波次/经济的推算。

export const MINION_ITEM_IDS = [140, 142] as const;
export type MinionItemId = typeof MINION_ITEM_IDS[number];

export interface MinionMovementSpeeds {
  standing: number;
  running: number;
  sprinting: number;
}

// 中文：小兵模板的固定基础值（血量、护盾、攻击段与移动速度）。
export interface MinionTemplate {
  itemId: MinionItemId;
  roleId: number;
  kind: "melee" | "ranged";
  kindLabel: "近战" | "远程";
  health: number;
  shield: number;
  normalAttackSegments: readonly number[];
  /** A weapon-template value that is not affected by InitialAttack. */
  heavyAttack: number | null;
  movementCmPerSecond: MinionMovementSpeeds;
  attackIntervalSeconds: number;
  attackIntervalApproximate: boolean;
}

/** Role, weapon, movement-component and AI-init values before UGC scaling. */
// 中文：两种小兵（140 近战 / 142 远程）的模板数据。
export const MINION_TEMPLATES: Readonly<Record<MinionItemId, MinionTemplate>> = {
  140: {
    itemId: 140,
    roleId: 513,
    kind: "melee",
    kindLabel: "近战",
    health: 100,
    shield: 100,
    normalAttackSegments: [30, 30],
    heavyAttack: 50,
    movementCmPerSecond: { standing: 540, running: 640, sprinting: 700 },
    // The serialized value is the nearest float32 to 0.8.
    attackIntervalSeconds: Math.fround(0.8),
    attackIntervalApproximate: true,
  },
  142: {
    itemId: 142,
    roleId: 511,
    kind: "ranged",
    kindLabel: "远程",
    health: 100,
    shield: 100,
    normalAttackSegments: [30],
    heavyAttack: null,
    movementCmPerSecond: { standing: 540, running: 640, sprinting: 700 },
    attackIntervalSeconds: 1,
    attackIntervalApproximate: false,
  },
};

// 中文：推塔模式支持的各类游戏模式 ID。
export const COMBAT_MODE_IDS = [2, 13, 15, 27, 36, 23, 39, 21] as const;
export type CombatModeId = typeof COMBAT_MODE_IDS[number];

export interface ModeCombatCurvePoint {
  /** The literal role/configuration key stored in the SimpleCurve. */
  curveKey: number;
  health: number;
  armor: number;
  damageFactor: number;
  speedFactor: number;
}

// 中文：单个模式的开局属性曲线：血量、护甲、伤害与速度系数。
export interface ModeCombatCurve {
  gameMode: CombatModeId;
  label: string;
  sourceAsset: string;
  points: readonly ModeCombatCurvePoint[];
}

const STANDARD_KEYS = [0, 1, 2, 3, 16, 32, 48] as const;

function points(
  curveKeys: readonly number[],
  health: readonly number[],
  armor: readonly number[],
): ModeCombatCurvePoint[] {
  if (curveKeys.length !== health.length || curveKeys.length !== armor.length) {
    throw new Error("mode combat curve arrays must have equal lengths");
  }
  return curveKeys.map((curveKey, index) => ({
    curveKey,
    health: health[index],
    armor: armor[index],
    damageFactor: 1,
    speedFactor: 1,
  }));
}

function repeated(value: number, count: number): number[] {
  return Array.from({ length: count }, () => value);
}

function standardPoints(health: number, armor: readonly number[] | number): ModeCombatCurvePoint[] {
  return points(
    STANDARD_KEYS,
    repeated(health, STANDARD_KEYS.length),
    typeof armor === "number" ? repeated(armor, STANDARD_KEYS.length) : armor,
  );
}

const STANDARD_ARMOR = [80, 85, 90, 80, 80, 80, 80] as const;

/** Mode initialization values from each mode's init CurveTable. */
// 中文：各游戏模式的开局属性表，键为游戏模式 ID。
export const MODE_COMBAT_CURVES: Readonly<Record<CombatModeId, ModeCombatCurve>> = {
  2: {
    gameMode: 2,
    label: "爆破入侵",
    sourceAsset: "/Game/PaperMan/CSV/CT_InitAttribute_Bomb",
    points: standardPoints(130, STANDARD_ARMOR),
  },
  13: {
    gameMode: 13,
    label: "无限团竞",
    sourceAsset: "/Game/PaperMan/CSV/CT_InitAttribute_Team",
    points: standardPoints(130, STANDARD_ARMOR),
  },
  15: {
    gameMode: 15,
    label: "晶源感染",
    sourceAsset: "/Game/PaperMan/CSV/CT_InitAttribute_Zombie",
    points: points(
      [0, 1, 2, 3, 4, 5, 32, 48],
      [100, 2000, 2300, 2300, 2300, 2000, 100, 100],
      [40, 600, 800, 800, 550, 600, 40, 40],
    ),
  },
  27: {
    gameMode: 27,
    label: "极限刀战",
    sourceAsset: "/Game/PaperMan/CSV/CT_InitAttribute_ExtremeKnifeFight",
    points: standardPoints(130, 80),
  },
  36: {
    gameMode: 36,
    label: "晶源追击",
    sourceAsset: "/Game/PaperMan/CSV/CT_InitAttribute_ZombieChase",
    points: points(
      [0, 1, 2, 3, 4, 5, 16, 32, 48],
      [100, 6000, 6000, 6000, 6000, 6000, 100, 100, 100],
      [40, 3000, 3000, 3000, 3000, 3000, 40, 40, 40],
    ),
  },
  23: {
    gameMode: 23,
    label: "炸弹派对",
    sourceAsset: "/Game/PaperMan/CSV/CT_InitAttribute_BombPass",
    points: standardPoints(1000, 1000),
  },
  39: {
    gameMode: 39,
    label: "团队跑酷",
    sourceAsset: "/Game/PaperMan/CSV/CT_InitAttribute_Parkour",
    points: standardPoints(130, STANDARD_ARMOR),
  },
  21: {
    gameMode: 21,
    label: "推塔射击",
    sourceAsset: "/Game/PaperMan/CSV/CT_InitAttribute_Mosa",
    points: standardPoints(300, 500),
  },
};

// 中文：按游戏模式取属性曲线，未知模式返回 null。
export function modeCombatCurveFor(gameMode: number): ModeCombatCurve | null {
  return COMBAT_MODE_IDS.includes(gameMode as CombatModeId)
    ? MODE_COMBAT_CURVES[gameMode as CombatModeId]
    : null;
}

/** Exact-key lookup only; no role, level, wave or interpolation meaning is assumed. */
// 中文：按曲线键精确查点，不做插值或等级推断。
export function modeCombatPointAt(gameMode: number, curveKey: number): ModeCombatCurvePoint | null {
  return modeCombatCurveFor(gameMode)?.points.find((point) => point.curveKey === curveKey) ?? null;
}

export interface MinionInitialMultipliers {
  health: number;
  attack: number;
  speed: number;
}

export interface MinionPerWaveMultipliers {
  health: number;
  attack: number;
}

// 中文：小兵缩放后的数值：初始倍率、血量、攻击段与移动速度。
export interface MinionScaledValues {
  multipliers: MinionInitialMultipliers;
  source: "mode" | "template";
  baseHealth: number;
  armor: number;
  damageFactor: number;
  speedFactor: number;
  health: number;
  normalAttackSegments: readonly number[];
  effectiveHeavyAttack: number | null;
  movementCmPerSecond: MinionMovementSpeeds;
}

export interface MinionWaveCandidate extends MinionScaledValues {
  /** Whether wave one consumes zero or one per-wave increments. */
  firstWaveOffset: 0 | 1;
  appliedWaveIncrements: number;
}

export interface ConditionalMinionWaveValues {
  status: "conditional";
  wave: number;
  perWave: MinionPerWaveMultipliers;
  candidates: readonly [MinionWaveCandidate, MinionWaveCandidate];
  note: string;
}

export interface MinionModeConfiguration {
  curve: ModeCombatCurve;
  selectedPoint: ModeCombatCurvePoint;
}

export interface PushTowerEconomyInput {
  baseGold: number;
  baseExperience: number;
  /** Stored EachMinionGold value: one UI step is approximately 0.1f. */
  goldPerWaveStoredMultiplier: number;
  /** Stored EachMinionExp value: one UI step is approximately 0.1f. */
  experiencePerWaveStoredMultiplier: number;
}

export interface PushTowerEconomyWaveCandidate {
  firstWaveOffset: 0 | 1;
  appliedWaveIncrements: number;
  goldMultiplier: number;
  experienceMultiplier: number;
  killGold: number;
  killExperience: number;
}

export interface ConditionalPushTowerEconomyWave {
  status: "conditional";
  wave: number;
  candidates: readonly [PushTowerEconomyWaveCandidate, PushTowerEconomyWaveCandidate];
  note: string;
}

// 中文：推塔模式下击杀奖励的逐波候选值。
export interface PushTowerEconomyValues {
  baseGold: number;
  baseExperience: number;
  goldPerWaveStoredMultiplier: number;
  experiencePerWaveStoredMultiplier: number;
  conditionalWave: ConditionalPushTowerEconomyWave | null;
}

export interface MinionCombatValuesInput {
  itemId: number;
  gameMode: number;
  initial: MinionInitialMultipliers;
  perWave?: MinionPerWaveMultipliers;
  /** One-based display wave. Omit it when no wave-specific estimate is wanted. */
  wave?: number;
  /** Optional literal mode-curve key. Configured modes default to key 0. */
  modeCurveKey?: number;
  /** Kill rewards exposed by items 140/142 only for push-tower mode. */
  economy?: PushTowerEconomyInput;
}

export interface MinionCombatValues {
  template: MinionTemplate;
  initial: MinionScaledValues;
  conditionalWave: ConditionalMinionWaveValues | null;
  modeConfiguration: MinionModeConfiguration | null;
  /** Present only when `gameMode === 21` and an economy input was supplied. */
  economy: PushTowerEconomyValues | null;
}

function finite(value: number, label: string): number {
  if (!Number.isFinite(value)) throw new RangeError(`${label} must be finite`);
  return value;
}

interface MinionCombatBase {
  source: "mode" | "template";
  health: number;
  armor: number;
  damageFactor: number;
  speedFactor: number;
}

function scaledValues(
  template: MinionTemplate,
  base: MinionCombatBase,
  multipliers: MinionInitialMultipliers,
): MinionScaledValues {
  const health = finite(multipliers.health, "initial health multiplier");
  const attack = finite(multipliers.attack, "initial attack multiplier");
  const speed = finite(multipliers.speed, "initial speed multiplier");
  return {
    multipliers: { health, attack, speed },
    source: base.source,
    baseHealth: base.health,
    armor: base.armor,
    damageFactor: base.damageFactor,
    speedFactor: base.speedFactor,
    health: base.health * health,
    normalAttackSegments: template.normalAttackSegments.map((value) => (
      value * base.damageFactor * attack
    )),
    effectiveHeavyAttack: template.heavyAttack === null
      ? null
      : template.heavyAttack * base.damageFactor,
    movementCmPerSecond: {
      standing: template.movementCmPerSecond.standing * base.speedFactor * speed,
      running: template.movementCmPerSecond.running * base.speedFactor * speed,
      sprinting: template.movementCmPerSecond.sprinting * base.speedFactor * speed,
    },
  };
}

function waveCandidate(
  template: MinionTemplate,
  base: MinionCombatBase,
  initial: MinionInitialMultipliers,
  perWave: MinionPerWaveMultipliers,
  wave: number,
  firstWaveOffset: 0 | 1,
): MinionWaveCandidate {
  const appliedWaveIncrements = wave - 1 + firstWaveOffset;
  return {
    ...scaledValues(template, base, {
      health: initial.health + perWave.health * appliedWaveIncrements,
      attack: initial.attack + perWave.attack * appliedWaveIncrements,
      speed: initial.speed,
    }),
    firstWaveOffset,
    appliedWaveIncrements,
  };
}

// 中文：推塔模式经济计算；首波是否计入一圈尚未确认，故保留两种候选。
function pushTowerEconomy(
  input: PushTowerEconomyInput,
  wave: number | undefined,
): PushTowerEconomyValues {
  const baseGold = finite(input.baseGold, "base kill gold");
  const baseExperience = finite(input.baseExperience, "base kill experience");
  const goldPerWaveStoredMultiplier = finite(
    input.goldPerWaveStoredMultiplier,
    "stored gold multiplier per wave",
  );
  const experiencePerWaveStoredMultiplier = finite(
    input.experiencePerWaveStoredMultiplier,
    "stored experience multiplier per wave",
  );
  const candidate = (firstWaveOffset: 0 | 1): PushTowerEconomyWaveCandidate => {
    if (wave === undefined) throw new Error("economy wave candidate requires a wave");
    const appliedWaveIncrements = wave - 1 + firstWaveOffset;
    const goldMultiplier = 1 + goldPerWaveStoredMultiplier * appliedWaveIncrements;
    const experienceMultiplier = 1 + experiencePerWaveStoredMultiplier * appliedWaveIncrements;
    return {
      firstWaveOffset,
      appliedWaveIncrements,
      goldMultiplier,
      experienceMultiplier,
      killGold: baseGold * goldMultiplier,
      killExperience: baseExperience * experienceMultiplier,
    };
  };
  return {
    baseGold,
    baseExperience,
    goldPerWaveStoredMultiplier,
    experiencePerWaveStoredMultiplier,
    conditionalWave: wave === undefined
      ? null
      : {
          status: "conditional",
          wave,
          candidates: [candidate(0), candidate(1)],
          note: "经济字段沿用尚未确认的首波索引语义，因此同时保留 firstWaveOffset=0/1。",
        },
  };
}

/**
 * Calculate only the values supported by the spawn-point evidence.
 *
 * A configured mode curve supplies the base health, armor, damage factor and
 * speed factor. Only modes without a configured point fall back to the item
 * template. The two wave candidates preserve the unresolved CurWaveIndex
 * convention instead of presenting either interpretation as final.
 */
// 中文：只计算有证据支持的数值；优先用模式曲线，否则回退到模板。
export function calculateMinionCombatValues(input: MinionCombatValuesInput): MinionCombatValues | null {
  const template = MINION_TEMPLATES[input.itemId as MinionItemId];
  if (!template) return null;

  const curve = modeCombatCurveFor(input.gameMode);
  const selectedPoint = curve
    ? curve.points.find((point) => point.curveKey === (input.modeCurveKey ?? 0))
      ?? curve.points.find((point) => point.curveKey === 0)
      ?? curve.points[0]
      ?? null
    : null;
  const modeConfiguration = curve && selectedPoint ? { curve, selectedPoint } : null;
  const base: MinionCombatBase = selectedPoint
    ? {
        source: "mode",
        health: selectedPoint.health,
        armor: selectedPoint.armor,
        damageFactor: selectedPoint.damageFactor,
        speedFactor: selectedPoint.speedFactor,
      }
    : {
        source: "template",
        health: template.health,
        armor: template.shield,
        damageFactor: 1,
        speedFactor: 1,
      };
  const initial = scaledValues(template, base, input.initial);
  const economy = input.gameMode === 21 && input.economy
    ? pushTowerEconomy(input.economy, input.wave)
    : null;

  if (input.wave === undefined) {
    return { template, initial, conditionalWave: null, modeConfiguration, economy };
  }
  if (!Number.isInteger(input.wave) || input.wave < 1) {
    throw new RangeError("wave must be a positive integer");
  }
  const perWave = input.perWave ?? { health: 0, attack: 0 };
  const healthPerWave = finite(perWave.health, "health multiplier per wave");
  const attackPerWave = finite(perWave.attack, "attack multiplier per wave");
  const normalizedPerWave = { health: healthPerWave, attack: attackPerWave };
  const conditionalWave: ConditionalMinionWaveValues = {
    status: "conditional",
    wave: input.wave,
    perWave: normalizedPerWave,
    candidates: [
      waveCandidate(template, base, initial.multipliers, normalizedPerWave, input.wave, 0),
      waveCandidate(template, base, initial.multipliers, normalizedPerWave, input.wave, 1),
    ],
    note: "首波是否立即计入一次每波倍率尚未确认，因此同时保留 firstWaveOffset=0/1。",
  };
  return { template, initial, conditionalWave, modeConfiguration, economy };
}
