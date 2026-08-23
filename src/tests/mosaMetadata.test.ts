import { describe, expect, it } from "vitest";
import {
  formatMosaCardDescription,
  formatMosaRoleLabel,
  MOSA_ATTRIBUTES,
  MOSA_CARDS,
  MOSA_ROLE_BY_ID,
  MOSA_ROLES,
} from "../tools/mosaMetadata";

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

  it("formats the native level-one description parameters without leaking placeholders", () => {
    const byId = new Map(MOSA_CARDS.map((card) => [card.cardId, card]));
    expect(formatMosaCardDescription(byId.get(900001)!)).toBe("移速+5%");
    expect(formatMosaCardDescription(byId.get(900013)!)).toBe("受伤降低-10%");
    expect(formatMosaCardDescription(byId.get(900035)!)).toBe("根据自己护甲血量总值的1%转化成百分比伤害值");
    expect(formatMosaCardDescription(byId.get(900038)!)).toBe("主副武器射击可以回血7%");
    expect(MOSA_CARDS.map(formatMosaCardDescription).every((description) => !/\{\s*\d*\s*\}/.test(description))).toBe(true);
  });

  it("maps every supported MOSA role ID to its Chinese name with an explicit fallback", () => {
    expect(MOSA_ROLES).toEqual([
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
    ]);
    expect(MOSA_ROLE_BY_ID.get(137)?.name).toBe("香奈美");
    expect(formatMosaRoleLabel(101)).toBe("米雪儿·李（ID 101）");
    expect(formatMosaRoleLabel(999)).toBe("未知角色（ID 999）");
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
