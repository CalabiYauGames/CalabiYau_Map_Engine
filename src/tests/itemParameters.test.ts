// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ItemAttribute } from "../api/contracts";
import {
  FLOAT32_MAX,
  isFiniteFloat32,
  parameterBounds,
  shownOf,
  snapShown,
  storedOf,
} from "../ui/editor/ParameterSection";

/** The real rows, because the traps are in their actual numbers. */
const attribute = (over: Partial<ItemAttribute>): ItemAttribute => ({
  id: 0, name: "", description: "", kind: 1,
  conversionRate: 1, default: 1, min: 1, max: 50, step: 1, options: [],
  ...over,
});

const RANGE = attribute({ id: 8, name: "TurretAttackRange", conversionRate: 1000, default: 1000, min: 1, max: 6 });
const HEALTH = attribute({ id: 6, name: "TurretHealth", default: 15000, min: 750, max: 100000, step: 50 });
const RAMP = attribute({ id: 23, name: "EachMinionAttack", conversionRate: 0.1, default: 0, min: 0, max: 10, step: 1 });

describe("what is stored and what is shown", () => {
  /**
   * The whole reason this file exists. 防御塔's 攻击范围 runs 1..6 in the panel
   * and 1000..6000 in the file, so a UI that edited the stored float would show
   * a range of 6 as out of bounds and clamp it to 6.
   */
  it("divides by the conversion rate to show and multiplies to store", () => {
    expect(shownOf(RANGE, 3000)).toBe(3);
    expect(storedOf(RANGE, 3)).toBe(3000);
    expect(shownOf(RANGE, RANGE.default)).toBe(1);
  });

  it("survives a rate below one without a float tail", () => {
    // 0.1 * 3 is 0.30000000000000004 in binary floating point, and that would
    // go into the file and come back as a value the panel cannot match.
    expect(storedOf(RAMP, 3)).toBe(0.3);
    expect(shownOf(RAMP, 0.3)).toBe(3);
    expect(storedOf(RAMP, 0)).toBe(0);
  });

  it("rounds onto the step before clamping, the way the game does", () => {
    // 防御塔血量 steps by 50 from 750.
    expect(snapShown(HEALTH, 812)).toBe(800);
    expect(snapShown(HEALTH, 837)).toBe(850);
    // Past the maximum lands *on* it rather than on the last step below it:
    // 100000 is not a multiple of 50 away from nothing, but it is the bound.
    expect(snapShown(HEALTH, 999999)).toBe(100000);
    expect(snapShown(HEALTH, 0)).toBe(750);
  });

  it("keeps a choice's values exactly, since they are the labels' keys", () => {
    const camp = attribute({ id: 10, kind: 2, default: 3, min: 1, max: 3, options: [
      { value: 1, label: "红方" }, { value: 2, label: "蓝方" }, { value: 3, label: "中立" },
    ] });
    expect(shownOf(camp, 2)).toBe(2);
    expect(storedOf(camp, 2)).toBe(2);
    // Out of range still lands inside it, so a stale file cannot show a button
    // that does not exist as selected.
    expect(shownOf(camp, 9)).toBe(3);
  });

  it("treats a rate of zero as one rather than dividing by it", () => {
    expect(shownOf(attribute({ conversionRate: 0, min: 0, max: 10 }), 4)).toBe(4);
  });

  it.each([140, 142])("treats minion spawner %i scalar limits as recommendations", (itemId) => {
    expect(snapShown(HEALTH, 250000, itemId)).toBe(250000);
    expect(shownOf(HEALTH, 250000, itemId)).toBe(250000);
    expect(storedOf(HEALTH, 250000, itemId)).toBe(250000);
    expect(snapShown(HEALTH, -250000, itemId)).toBe(-250000);
    expect(parameterBounds(HEALTH, itemId).recommended).toBe(true);
  });

  it("scales the float32 hard limit into each attribute's shown units", () => {
    for (const rate of [0.01, 0.1, 1, 100]) {
      const scaled = attribute({ conversionRate: rate, min: 0, max: 10, step: 1 });
      const bounds = parameterBounds(scaled, 140);
      expect(bounds.max).toBe(FLOAT32_MAX / rate);
      expect(bounds.min).toBe(-FLOAT32_MAX / rate);

      const atLimit = storedOf(scaled, bounds.max, 140);
      const aboveLimit = storedOf(scaled, bounds.max * 2, 140);
      expect(atLimit).toBeLessThanOrEqual(FLOAT32_MAX);
      expect(aboveLimit).toBeLessThanOrEqual(FLOAT32_MAX);
      expect(isFiniteFloat32(atLimit)).toBe(true);
      expect(isFiniteFloat32(aboveLimit)).toBe(true);
    }
  });

  it("does not relax choices or neighboring item IDs", () => {
    const camp = attribute({ id: 10, kind: 2, default: 3, min: 1, max: 3, options: [
      { value: 1, label: "红方" }, { value: 2, label: "蓝方" }, { value: 3, label: "中立" },
    ] });
    expect(shownOf(camp, 9, 140)).toBe(3);
    expect(parameterBounds(camp, 140).recommended).toBe(false);

    for (const itemId of [77, 141, 143]) {
      expect(snapShown(HEALTH, 250000, itemId)).toBe(100000);
      expect(parameterBounds(HEALTH, itemId)).toEqual({ min: 750, max: 100000, recommended: false });
    }
  });
});
