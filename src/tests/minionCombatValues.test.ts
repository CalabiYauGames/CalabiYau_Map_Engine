import { describe, expect, it } from "vitest";
import {
  COMBAT_MODE_IDS,
  MINION_TEMPLATES,
  MODE_COMBAT_CURVES,
  calculateMinionCombatValues,
  modeCombatPointAt,
} from "../tools/minionCombatValues";

describe("minion combat value model", () => {
  it("keeps the complete melee and ranged templates", () => {
    expect(MINION_TEMPLATES[140]).toMatchObject({
      roleId: 513,
      kind: "melee",
      health: 100,
      shield: 100,
      normalAttackSegments: [30, 30],
      heavyAttack: 50,
      movementCmPerSecond: { standing: 540, running: 640, sprinting: 700 },
      attackIntervalApproximate: true,
    });
    expect(MINION_TEMPLATES[140].attackIntervalSeconds).toBe(Math.fround(0.8));
    expect(MINION_TEMPLATES[142]).toMatchObject({
      roleId: 511,
      kind: "ranged",
      health: 100,
      shield: 100,
      normalAttackSegments: [30],
      heavyAttack: null,
      movementCmPerSecond: { standing: 540, running: 640, sprinting: 700 },
      attackIntervalSeconds: 1,
      attackIntervalApproximate: false,
    });
  });

  it("uses the configured mode point as the initial combat base", () => {
    const values = calculateMinionCombatValues({
      itemId: 140,
      gameMode: 13,
      initial: { health: 3, attack: 2, speed: 4 },
    });

    expect(values?.initial).toEqual({
      multipliers: { health: 3, attack: 2, speed: 4 },
      source: "mode",
      baseHealth: 130,
      armor: 80,
      damageFactor: 1,
      speedFactor: 1,
      health: 390,
      normalAttackSegments: [60, 60],
      effectiveHeavyAttack: 50,
      movementCmPerSecond: { standing: 2160, running: 2560, sprinting: 2800 },
    });
    expect(values?.modeConfiguration?.selectedPoint.curveKey).toBe(0);
    expect(values?.conditionalWave).toBeNull();
    expect(values?.economy).toBeNull();
  });

  it("falls back to the item template only when the mode has no configuration", () => {
    const values = calculateMinionCombatValues({
      itemId: 140,
      gameMode: 999,
      initial: { health: 3, attack: 2, speed: 4 },
    });

    expect(values?.initial).toMatchObject({
      source: "template",
      baseHealth: 100,
      armor: 100,
      damageFactor: 1,
      speedFactor: 1,
      health: 300,
      normalAttackSegments: [60, 60],
      effectiveHeavyAttack: 50,
      movementCmPerSecond: { standing: 2160, running: 2560, sprinting: 2800 },
    });
    expect(values?.modeConfiguration).toBeNull();
  });

  it("preserves both unresolved wave-index interpretations", () => {
    const values = calculateMinionCombatValues({
      itemId: 142,
      gameMode: 2,
      initial: { health: 1, attack: 2, speed: 1.5 },
      perWave: { health: 0.1, attack: 0.2 },
      wave: 3,
    });

    expect(values?.conditionalWave?.status).toBe("conditional");
    expect(values?.conditionalWave?.candidates).toEqual([
      {
        firstWaveOffset: 0,
        appliedWaveIncrements: 2,
        multipliers: { health: 1.2, attack: 2.4, speed: 1.5 },
        source: "mode",
        baseHealth: 130,
        armor: 80,
        damageFactor: 1,
        speedFactor: 1,
        health: 156,
        normalAttackSegments: [72],
        effectiveHeavyAttack: null,
        movementCmPerSecond: { standing: 810, running: 960, sprinting: 1050 },
      },
      {
        firstWaveOffset: 1,
        appliedWaveIncrements: 3,
        multipliers: { health: 1.3, attack: 2.6, speed: 1.5 },
        source: "mode",
        baseHealth: 130,
        armor: 80,
        damageFactor: 1,
        speedFactor: 1,
        health: 169,
        normalAttackSegments: [78],
        effectiveHeavyAttack: null,
        movementCmPerSecond: { standing: 810, running: 960, sprinting: 1050 },
      },
    ]);
  });

  it("rejects impossible wave numbers and non-finite multipliers", () => {
    expect(() => calculateMinionCombatValues({
      itemId: 140,
      gameMode: 2,
      initial: { health: 1, attack: 1, speed: 1 },
      wave: 0,
    })).toThrow("wave must be a positive integer");
    expect(() => calculateMinionCombatValues({
      itemId: 140,
      gameMode: 2,
      initial: { health: 1, attack: Number.NaN, speed: 1 },
    })).toThrow("initial attack multiplier must be finite");
    expect(calculateMinionCombatValues({
      itemId: 999,
      gameMode: 2,
      initial: { health: 1, attack: 1, speed: 1 },
    })).toBeNull();
  });

  it("calculates push-tower kill economy with both wave-offset candidates", () => {
    const values = calculateMinionCombatValues({
      itemId: 140,
      gameMode: 21,
      initial: { health: 1, attack: 1, speed: 1 },
      wave: 3,
      economy: {
        baseGold: 30,
        baseExperience: 40,
        goldPerWaveStoredMultiplier: 0.1,
        experiencePerWaveStoredMultiplier: 0.2,
      },
    });

    expect(values?.economy).toMatchObject({
      baseGold: 30,
      baseExperience: 40,
      goldPerWaveStoredMultiplier: 0.1,
      experiencePerWaveStoredMultiplier: 0.2,
      conditionalWave: { status: "conditional", wave: 3 },
    });
    expect(values?.economy?.conditionalWave?.candidates).toEqual([
      {
        firstWaveOffset: 0,
        appliedWaveIncrements: 2,
        goldMultiplier: 1.2,
        experienceMultiplier: 1.4,
        killGold: 36,
        killExperience: 56,
      },
      {
        firstWaveOffset: 1,
        appliedWaveIncrements: 3,
        goldMultiplier: 1.3,
        experienceMultiplier: 1.6,
        killGold: 39,
        killExperience: 64,
      },
    ]);
  });

  it("keeps push-tower economy out of every other game mode", () => {
    const economy = {
      baseGold: 30,
      baseExperience: 30,
      goldPerWaveStoredMultiplier: 0.1,
      experiencePerWaveStoredMultiplier: 0.1,
    };
    const nonPushTower = calculateMinionCombatValues({
      itemId: 142,
      gameMode: 13,
      initial: { health: 1, attack: 1, speed: 1 },
      wave: 1,
      economy,
    });
    const pushTowerWithoutEconomy = calculateMinionCombatValues({
      itemId: 142,
      gameMode: 21,
      initial: { health: 1, attack: 1, speed: 1 },
      wave: 1,
    });

    expect(nonPushTower?.economy).toBeNull();
    expect(pushTowerWithoutEconomy?.economy).toBeNull();
  });

  it("keeps push-tower base rewards when no wave was requested", () => {
    const values = calculateMinionCombatValues({
      itemId: 140,
      gameMode: 21,
      initial: { health: 1, attack: 1, speed: 1 },
      economy: {
        baseGold: 30,
        baseExperience: 30,
        goldPerWaveStoredMultiplier: Math.fround(0.1),
        experiencePerWaveStoredMultiplier: Math.fround(0.1),
      },
    });

    expect(values?.economy?.baseGold).toBe(30);
    expect(values?.economy?.baseExperience).toBe(30);
    expect(values?.economy?.goldPerWaveStoredMultiplier).toBe(Math.fround(0.1));
    expect(values?.economy?.conditionalWave).toBeNull();
  });
});

describe("mode combat configurations", () => {
  it.each([
    [2, 130, 80],
    [13, 130, 80],
    [15, 100, 40],
    [27, 130, 80],
    [36, 100, 40],
    [23, 1000, 1000],
    [39, 130, 80],
    [21, 300, 500],
  ] as const)("applies mode %i key 0 as the current base", (gameMode, health, armor) => {
    const values = calculateMinionCombatValues({
      itemId: 140,
      gameMode,
      initial: { health: 1, attack: 1, speed: 1 },
    });

    expect(values?.modeConfiguration?.selectedPoint.curveKey).toBe(0);
    expect(values?.initial).toMatchObject({
      source: "mode",
      baseHealth: health,
      health,
      armor,
    });
  });

  it("contains the exact health and armor keys from all eight CurveTables", () => {
    const expected = {
      2: [
        [0, 130, 80], [1, 130, 85], [2, 130, 90], [3, 130, 80],
        [16, 130, 80], [32, 130, 80], [48, 130, 80],
      ],
      13: [
        [0, 130, 80], [1, 130, 85], [2, 130, 90], [3, 130, 80],
        [16, 130, 80], [32, 130, 80], [48, 130, 80],
      ],
      15: [
        [0, 100, 40], [1, 2000, 600], [2, 2300, 800], [3, 2300, 800],
        [4, 2300, 550], [5, 2000, 600], [32, 100, 40], [48, 100, 40],
      ],
      27: [
        [0, 130, 80], [1, 130, 80], [2, 130, 80], [3, 130, 80],
        [16, 130, 80], [32, 130, 80], [48, 130, 80],
      ],
      36: [
        [0, 100, 40], [1, 6000, 3000], [2, 6000, 3000], [3, 6000, 3000],
        [4, 6000, 3000], [5, 6000, 3000], [16, 100, 40], [32, 100, 40],
        [48, 100, 40],
      ],
      23: [
        [0, 1000, 1000], [1, 1000, 1000], [2, 1000, 1000], [3, 1000, 1000],
        [16, 1000, 1000], [32, 1000, 1000], [48, 1000, 1000],
      ],
      39: [
        [0, 130, 80], [1, 130, 85], [2, 130, 90], [3, 130, 80],
        [16, 130, 80], [32, 130, 80], [48, 130, 80],
      ],
      21: [
        [0, 300, 500], [1, 300, 500], [2, 300, 500], [3, 300, 500],
        [16, 300, 500], [32, 300, 500], [48, 300, 500],
      ],
    } as const;

    expect(COMBAT_MODE_IDS).toEqual([2, 13, 15, 27, 36, 23, 39, 21]);
    for (const gameMode of COMBAT_MODE_IDS) {
      expect(MODE_COMBAT_CURVES[gameMode].points.map((point) => [
        point.curveKey, point.health, point.armor,
      ])).toEqual(expected[gameMode]);
      expect(MODE_COMBAT_CURVES[gameMode].points.every((point) => (
        point.damageFactor === 1 && point.speedFactor === 1
      ))).toBe(true);
    }
  });

  it("exposes all eight curves as active mode configurations", () => {
    for (const gameMode of COMBAT_MODE_IDS) {
      expect(MODE_COMBAT_CURVES[gameMode]).toEqual(expect.objectContaining({
        gameMode,
        sourceAsset: expect.stringContaining("CT_InitAttribute_"),
        points: expect.any(Array),
      }));
      expect(MODE_COMBAT_CURVES[gameMode].points.length).toBeGreaterThan(0);
    }
  });

  it("looks up literal curve keys without inventing an index meaning", () => {
    expect(modeCombatPointAt(15, 4)).toEqual({
      curveKey: 4,
      health: 2300,
      armor: 550,
      damageFactor: 1,
      speedFactor: 1,
    });
    expect(modeCombatPointAt(15, 16)).toBeNull();
    expect(modeCombatPointAt(999, 0)).toBeNull();
  });

  it("selects a requested curve key and applies it to minion values", () => {
    const values = calculateMinionCombatValues({
      itemId: 140,
      gameMode: 15,
      initial: { health: 2, attack: 1, speed: 1 },
      modeCurveKey: 4,
    });

    expect(values?.modeConfiguration?.selectedPoint).toMatchObject({
      curveKey: 4,
      health: 2300,
      armor: 550,
    });
    expect(values?.initial).toMatchObject({
      source: "mode",
      baseHealth: 2300,
      armor: 550,
      health: 4600,
    });
  });

  it("falls back to key 0, not the template, when a requested key is absent", () => {
    const values = calculateMinionCombatValues({
      itemId: 140,
      gameMode: 15,
      initial: { health: 2, attack: 1, speed: 1 },
      modeCurveKey: 16,
    });

    expect(values?.modeConfiguration?.selectedPoint.curveKey).toBe(0);
    expect(values?.initial).toMatchObject({
      source: "mode",
      baseHealth: 100,
      armor: 40,
      health: 200,
    });
  });
});
