import { describe, expect, it } from "vitest";
import { MOSA_ATTRIBUTES, MOSA_CARDS } from "../tools/mosaMetadata";
import {
  cloneMosaSettings,
  createDefaultMosaSettings,
  decodeMosaSettings,
  encodeMosaSettings,
  float32ToWord,
  int32ToWord,
  MOSA_FLOAT32_MAX,
  MOSA_INT32_MAX,
  updateMosaAttribute,
  updateMosaCardPrice,
  wordToFloat32,
  wordToInt32,
  type MosaSettings,
} from "../tools/mosaSettings";

describe("MOSA setting parameter codec", () => {
  it("builds the game's 120-slot default with all 44 shipped cards", () => {
    const encoded = encodeMosaSettings(createDefaultMosaSettings());
    const decoded = decodeMosaSettings(encoded);

    expect(encoded).toHaveLength(120);
    expect(decoded.levels).toEqual([]);
    expect(decoded.roleMultipliers).toEqual([]);
    expect(decoded.attributes.map((entry) => entry.attributeId)).toEqual(
      MOSA_ATTRIBUTES.map((attribute) => attribute.id),
    );
    decoded.attributes.forEach((entry, index) => {
      expect(entry.value).toBeCloseTo(MOSA_ATTRIBUTES[index].default, 6);
    });
    expect(decoded.prices).toEqual(
      MOSA_CARDS.map((card) => ({ cardId: card.cardId, price: card.defaultPrice })),
    );
    expect(decoded.trailing).toEqual([]);
  });

  it("preserves a legacy 38-card map until new cards are explicitly enabled", () => {
    const legacy = createDefaultMosaSettings();
    legacy.prices = legacy.prices.filter((entry) => entry.cardId <= 900038);
    legacy.prices[0].price = 640;
    const original = encodeMosaSettings(legacy);
    expect(original).toHaveLength(108);

    const decoded = decodeMosaSettings(original);
    expect(encodeMosaSettings(decoded)).toEqual(original);
    expect(decoded.prices).toHaveLength(38);
    expect(decoded.prices.some((entry) => entry.cardId > 900038)).toBe(false);

    const updated = updateMosaCardPrice(decoded, 900045, 1250);
    expect(updated.prices.slice(0, -1)).toEqual(decoded.prices);
    expect(updated.prices.at(-1)).toEqual({ cardId: 900045, price: 1250 });
    expect(decodeMosaSettings(encodeMosaSettings(updated)).prices).toEqual(updated.prices);
    expect(encodeMosaSettings(decoded)).toEqual(original);
  });

  it("preserves unlisted card IDs and trailing bits when editing a new card", () => {
    const source = createDefaultMosaSettings();
    source.prices.push({ cardId: 900044, price: 830 });
    source.trailing = [0x8000_0000, 0x7f80_0001, 0xffff_ffff];

    const updated = updateMosaCardPrice(source, 900043, 570);
    const reopened = decodeMosaSettings(encodeMosaSettings(updated));
    expect(reopened.prices.find((entry) => entry.cardId === 900043)?.price).toBe(570);
    expect(reopened.prices.at(-1)).toEqual({ cardId: 900044, price: 830 });
    expect(reopened.trailing).toEqual(source.trailing);
    expect(source.prices.find((entry) => entry.cardId === 900043)?.price).toBe(300);
  });

  it("converts int32 and finite float32 fields through exact uint32 words", () => {
    for (const value of [0, 1, 14, 900001, MOSA_INT32_MAX, -0x8000_0000, -0x7fff_ffff]) {
      expect(wordToInt32(int32ToWord(value))).toBe(value);
    }
    expect(int32ToWord(-1)).toBe(0xffff_ffff);
    expect(wordToFloat32(int32ToWord(900001))).not.toBe(900001);
    expect(float32ToWord(-0)).toBe(0x8000_0000);
    expect(Object.is(wordToFloat32(0x8000_0000), -0)).toBe(true);
    expect(wordToFloat32(float32ToWord(1.25))).toBe(1.25);
    expect(wordToFloat32(float32ToWord(MOSA_FLOAT32_MAX))).toBe(MOSA_FLOAT32_MAX);
  });

  it("encodes the signed int32 and finite float32 maximums in every scalar container", () => {
    const settings: MosaSettings = {
      levels: [{
        expRequired: MOSA_INT32_MAX,
        bonusMaxHealth: MOSA_FLOAT32_MAX,
        bonusAttack: MOSA_FLOAT32_MAX,
      }],
      roleMultipliers: [{ roleId: MOSA_INT32_MAX, health: MOSA_FLOAT32_MAX, attack: MOSA_FLOAT32_MAX }],
      attributes: [{ attributeId: MOSA_INT32_MAX, value: MOSA_FLOAT32_MAX }],
      prices: [{ cardId: MOSA_INT32_MAX, price: MOSA_INT32_MAX }],
      trailing: [],
    };

    expect(decodeMosaSettings(encodeMosaSettings(settings))).toEqual(settings);
    settings.attributes[0].value = MOSA_FLOAT32_MAX * 2;
    expect(() => encodeMosaSettings(settings)).toThrow(/outside the float32 range/);
  });

  it("round-trips every known field, entry order, and trailing slot bit-for-bit", () => {
    const settings: MosaSettings = {
      levels: [
        { expRequired: 300, bonusMaxHealth: 1.25, bonusAttack: -0.5 },
        { expRequired: 700, bonusMaxHealth: 2.5, bonusAttack: 0.75 },
      ],
      roleMultipliers: [
        { roleId: 104, health: 1.1, attack: 0.95 },
        { roleId: 7, health: 0.8, attack: 1.2 },
      ],
      attributes: [
        { attributeId: 16, value: 30 },
        { attributeId: 2, value: 1.5 },
        { attributeId: 999, value: -0 },
      ],
      prices: [
        { cardId: 900038, price: 1230 },
        { cardId: 900001, price: 300 },
      ],
      trailing: [
        float32ToWord(42.25),
        0x8000_0000,
        0xffff_ffff,
        0x7f80_0001,
        0xff80_0000,
      ],
    };
    const first = encodeMosaSettings(settings);
    const second = encodeMosaSettings(decodeMosaSettings(first));

    expect(second).toEqual(first);
    expect(decodeMosaSettings(first).attributes.map((entry) => entry.attributeId)).toEqual([16, 2, 999]);
    expect(decodeMosaSettings(first).prices.map((entry) => entry.cardId)).toEqual([900038, 900001]);
    expect(decodeMosaSettings(first).trailing).toEqual(settings.trailing);
  });

  it("clones and updates without mutating or reordering the source", () => {
    const source = createDefaultMosaSettings();
    const cloned = cloneMosaSettings(source);
    const attribute = updateMosaAttribute(source, 2, 9);
    const price = updateMosaCardPrice(attribute, 900001, 640);

    expect(cloned).toEqual(source);
    expect(cloned).not.toBe(source);
    expect(cloned.attributes[0]).not.toBe(source.attributes[0]);
    expect(source.attributes.find((entry) => entry.attributeId === 2)?.value).toBe(1);
    expect(source.prices.find((entry) => entry.cardId === 900001)?.price).toBe(300);
    expect(price.attributes.map((entry) => entry.attributeId)).toEqual(
      MOSA_ATTRIBUTES.map((entry) => entry.id),
    );
    expect(price.attributes.find((entry) => entry.attributeId === 2)?.value).toBe(9);
    expect(price.prices.find((entry) => entry.cardId === 900001)?.price).toBe(640);
  });

  it("rejects missing, negative, oversized, and truncated counts", () => {
    expect(() => decodeMosaSettings([])).toThrow(/truncated level count/);
    expect(() => decodeMosaSettings([int32ToWord(-0x7fff_ffff)])).toThrow(/cannot be negative/);
    expect(() => decodeMosaSettings([int32ToWord(1), int32ToWord(100)])).toThrow(/truncated level/);
    expect(() => decodeMosaSettings([int32ToWord(0)])).toThrow(/truncated role count/);

    const valid = encodeMosaSettings(createDefaultMosaSettings());
    expect(() => decodeMosaSettings(valid.slice(0, -1))).toThrow(/truncated price/);
  });

  it("rejects invalid scalar values and encoder input", () => {
    const params = encodeMosaSettings(createDefaultMosaSettings());
    params[4] = 0x7fc0_1234;
    expect(() => decodeMosaSettings(params)).toThrow(/attribute 0 value must be finite/);

    for (const invalid of [-1, 1.5, 0x1_0000_0000, Number.NaN]) {
      const invalidParams = encodeMosaSettings(createDefaultMosaSettings());
      invalidParams[invalidParams.length - 1] = invalid;
      expect(() => decodeMosaSettings(invalidParams)).toThrow(/must be a uint32 word/);
    }

    const settings = createDefaultMosaSettings();
    settings.prices[0].price = 1.5;
    expect(() => encodeMosaSettings(settings)).toThrow(/price 0 value must be an int32/);
    settings.prices[0].price = 300;
    settings.trailing = [-1];
    expect(() => encodeMosaSettings(settings)).toThrow(/must be a uint32 word/);
    expect(() => int32ToWord(0x8000_0000)).toThrow(/must be an int32/);
    expect(() => float32ToWord(Number.POSITIVE_INFINITY)).toThrow(/must be finite/);
  });
});
