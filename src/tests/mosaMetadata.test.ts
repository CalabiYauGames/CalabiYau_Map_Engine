import { describe, expect, it } from "vitest";
import { MOSA_ATTRIBUTES, MOSA_CARDS } from "../tools/mosaMetadata";

describe("push-tower module metadata", () => {
  it("contains every shipped MOSA card exactly once", () => {
    expect(MOSA_CARDS.map((card) => card.cardId)).toEqual(
      Array.from({ length: 38 }, (_, index) => 900001 + index),
    );
    expect(new Set(MOSA_CARDS.map((card) => card.cardId))).toHaveLength(38);
  });

  it("keeps the table's rarity prices", () => {
    const priceForRarity = { blue: 300, purple: 500, gold: 1000 } as const;
    expect(MOSA_CARDS.every((card) => card.defaultPrice === priceForRarity[card.rarity])).toBe(true);
    expect(MOSA_CARDS.filter((card) => card.rarity === "blue").map((card) => card.cardId)).toEqual([
      900001, 900015, 900030,
    ]);
  });

  it("contains every custom attribute with stored defaults and display bounds", () => {
    expect(MOSA_ATTRIBUTES.map((attribute) => attribute.id)).toEqual([
      1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12, 13, 15, 16,
    ]);
    expect(MOSA_ATTRIBUTES.filter((attribute) => attribute.attrType === 2)).toHaveLength(8);
    expect(MOSA_ATTRIBUTES.filter((attribute) => attribute.attrType === 4)).toHaveLength(6);

    for (const attribute of MOSA_ATTRIBUTES) {
      expect(attribute.default / attribute.conversionRate).toBeGreaterThanOrEqual(attribute.min);
      expect(attribute.default / attribute.conversionRate).toBeLessThanOrEqual(attribute.max);
      expect(attribute.step).toBeGreaterThan(0);
    }
  });
});
