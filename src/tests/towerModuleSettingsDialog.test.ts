import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShortcutStore } from "../state/shortcutStore";
import { useViewerStore } from "../state/viewerStore";
import {
  createDefaultMosaSettings,
  encodeMosaSettings,
  MOSA_FLOAT32_MAX,
  MOSA_INT32_MAX,
  type MosaSettings,
} from "../tools/mosaSettings";
import {
  TowerModuleSettingsDialog,
  type TowerModuleSettingsDialogProps,
} from "../ui/editor/TowerModuleSettingsDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const NEW_CARD_IDS = [900039, 900040, 900041, 900042, 900043, 900045] as const;

function mount(overrides: Partial<TowerModuleSettingsDialogProps> = {}) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  const props: TowerModuleSettingsDialogProps = {
    open: true,
    initial: createDefaultMosaSettings(),
    onApply: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  act(() => root.render(createElement(TowerModuleSettingsDialog, props)));
  return { holder, props, root };
}

function click(element: Element | null): void {
  if (!element) throw new Error("missing element");
  act(() => (element as HTMLElement).click());
}

function button(holder: HTMLElement, text: string): HTMLButtonElement {
  const found = [...holder.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  if (!found) throw new Error(`missing button: ${text}`);
  return found;
}

function numberInput(holder: HTMLElement, label: string): HTMLInputElement {
  const input = holder.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!input) throw new Error(`missing number input: ${label}`);
  return input;
}

function setNumber(input: HTMLInputElement, value: number): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("missing native input value setter");
  act(() => {
    input.focus();
    setter.call(input, String(value));
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.blur();
  });
}

function setText(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("missing native input value setter");
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function setSelect(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  if (!setter) throw new Error("missing native select value setter");
  act(() => {
    setter.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function appliedSettings(callback: ReturnType<typeof vi.fn>): MosaSettings {
  expect(callback).toHaveBeenCalledOnce();
  return callback.mock.calls[0][0] as MosaSettings;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
  useViewerStore.setState({ iconLibrary: null });
});

describe("push-tower module settings dialog", () => {
  it("renders four accessible tabs and every card including random ID 0", () => {
    useViewerStore.setState({
      iconLibrary: {
        urlById: new Map([900038, ...NEW_CARD_IDS].map((id) => [id, `/artifacts/icon-v1/${id}.png`])),
      },
    });
    const { holder } = mount({ initial: null });

    const dialog = holder.querySelector('[data-tower-module-settings="true"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(holder.querySelectorAll('[role="tab"]')).toHaveLength(4);
    expect(holder.querySelector('[data-mosa-tab="spending"]')?.getAttribute("aria-selected")).toBe("true");
    expect(holder.querySelector('[data-mosa-panel="spending"]')).not.toBeNull();
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(45);
    expect(holder.querySelector('[data-mosa-card-id="0"]')?.textContent).toContain("随机卡牌");
    expect(holder.querySelector('[data-mosa-card-id="900038"]')?.textContent).toContain("吸血枪");
    expect(holder.querySelector('[data-mosa-card-id="900038"] img')?.getAttribute("src"))
      .toBe("/artifacts/icon-v1/900038.png");
    expect(holder.querySelector('[data-mosa-card-id="900038"] .mosa-card-icon.is-missing')).toBeNull();
    expect(holder.querySelector('[data-mosa-card-id="900037"] .mosa-card-icon.is-missing')).not.toBeNull();
    expect(holder.querySelector('[data-mosa-card-id="0"] .mosa-card-icon.is-random')).not.toBeNull();
    expect(holder.textContent).toContain("主副武器射击可以回血7%");
    for (const id of NEW_CARD_IDS) {
      const row = holder.querySelector(`[data-mosa-card-id="${id}"]`);
      expect(row?.querySelector("img")?.getAttribute("src")).toBe(`/artifacts/icon-v1/${id}.png`);
      expect(row?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
    }
    expect(holder.querySelector('[data-mosa-card-id="900044"]')).toBeNull();
    expect(holder.textContent).not.toMatch(/\{\s*\d*\s*\}/);
  });

  it("offers new cards on legacy maps without silently enabling or repricing anything", () => {
    const initial = createDefaultMosaSettings();
    initial.prices = initial.prices.filter((entry) => entry.cardId <= 900038);
    initial.prices[0].price = 640;
    initial.prices.push({ cardId: 900044, price: 830 });
    initial.trailing = [0x7f80_0001, 0xffff_ffff];
    const original = encodeMosaSettings(initial);
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    for (const id of NEW_CARD_IDS) {
      const row = holder.querySelector(`[data-mosa-card-id="${id}"]`);
      expect(row).not.toBeNull();
      expect(row?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
    }
    click(button(holder, "应用"));
    expect(encodeMosaSettings(appliedSettings(onApply))).toEqual(original);
  });

  it("finds, enables, and prices the new cards on a legacy map", () => {
    const initial = createDefaultMosaSettings();
    initial.prices = initial.prices.filter((entry) => entry.cardId <= 900038);
    initial.prices.push({ cardId: 900044, price: 830 });
    initial.trailing = [0x7f80_0001];
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });
    const search = holder.querySelector<HTMLInputElement>('input[aria-label="按名称或卡牌 ID 筛选"]')!;

    setText(search, "打击");
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(3);
    click(button(holder, "全选当前筛选"));
    click(button(holder, "批量启用"));
    setNumber(numberInput(holder, "批量价格"), 465);
    click(button(holder, "应用批量价格"));
    setText(search, "900045");
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(1);
    expect(numberInput(holder, "背刺高手价格").valueAsNumber).toBe(1000);
    click(holder.querySelector('input[aria-label="启用背刺高手"]'));
    setNumber(numberInput(holder, "背刺高手价格"), 1250);
    click(button(holder, "应用"));

    const applied = appliedSettings(onApply);
    expect(applied.prices.slice(0, initial.prices.length)).toEqual(initial.prices);
    expect(applied.prices.slice(initial.prices.length)).toEqual([
      { cardId: 900039, price: 470 },
      { cardId: 900040, price: 470 },
      { cardId: 900041, price: 470 },
      { cardId: 900045, price: 1250 },
    ]);
    expect(applied.trailing).toEqual(initial.trailing);
  });

  it("filters cards by name, ID, rarity, and enabled state while selecting visible rows", () => {
    const { holder } = mount();
    const search = holder.querySelector<HTMLInputElement>('input[aria-label="按名称或卡牌 ID 筛选"]');
    const rarity = holder.querySelector<HTMLSelectElement>('select[aria-label="按稀有度筛选"]');
    const state = holder.querySelector<HTMLSelectElement>('select[aria-label="按启用状态筛选"]');
    if (!search || !rarity || !state) throw new Error("missing card filters");

    setText(search, "吸血枪");
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(1);
    expect(holder.querySelector('[data-mosa-card-id="900038"]')).not.toBeNull();

    setText(search, "900001");
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(1);
    expect(holder.querySelector('[data-mosa-card-id="900001"]')).not.toBeNull();

    setText(search, "");
    setSelect(rarity, "blue");
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(7);
    click(button(holder, "全选当前筛选"));
    expect(holder.querySelectorAll<HTMLInputElement>('input[aria-label^="选择"][aria-label$="用于批量操作"]:checked')).toHaveLength(7);
    expect(holder.querySelector(".mosa-card-filter-count")?.textContent).toContain("已选择 7");

    setSelect(state, "disabled");
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(0);
    expect(holder.textContent).toContain("没有符合筛选条件的卡牌");
    setSelect(rarity, "all");
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(1);
    expect(holder.querySelector('[data-mosa-card-id="0"]')).not.toBeNull();

    click(button(holder, "清空选择"));
    expect(holder.querySelector(".mosa-card-filter-count")?.textContent).toContain("已选择 0");
  });

  it("keeps bulk selection separate from enablement and updates only selected enabled prices", () => {
    const initial = createDefaultMosaSettings();
    initial.prices.push({ cardId: 777777, price: 80 });
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    click(holder.querySelector('input[aria-label="选择轻微之速用于批量操作"]'));
    click(holder.querySelector('input[aria-label="选择飘飞之速用于批量操作"]'));
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="启用轻微之速"]')?.checked).toBe(true);
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="启用飘飞之速"]')?.checked).toBe(true);

    setNumber(numberInput(holder, "批量价格"), 765);
    click(button(holder, "应用批量价格"));
    expect(numberInput(holder, "轻微之速价格").valueAsNumber).toBe(770);
    expect(numberInput(holder, "飘飞之速价格").valueAsNumber).toBe(770);
    expect(numberInput(holder, "爆头镜价格").valueAsNumber).toBe(500);

    click(button(holder, "应用"));
    const applied = appliedSettings(onApply);
    expect(applied.prices.find((entry) => entry.cardId === 900001)?.price).toBe(770);
    expect(applied.prices.find((entry) => entry.cardId === 900002)?.price).toBe(770);
    expect(applied.prices.find((entry) => entry.cardId === 900003)?.price).toBe(500);
    expect(applied.prices).toContainEqual({ cardId: 777777, price: 80 });
  });

  it("batch-enables and disables regular cards without touching unknown prices", () => {
    const initial = createDefaultMosaSettings();
    initial.prices = [{ cardId: 777777, price: 80 }];
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    click(holder.querySelector('input[aria-label="选择轻微之速用于批量操作"]'));
    click(holder.querySelector('input[aria-label="选择飘飞之速用于批量操作"]'));
    click(button(holder, "批量启用"));
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="启用轻微之速"]')?.checked).toBe(true);
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="启用飘飞之速"]')?.checked).toBe(true);

    click(button(holder, "批量禁用"));
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="启用轻微之速"]')?.checked).toBe(false);
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="启用飘飞之速"]')?.checked).toBe(false);
    click(button(holder, "批量启用"));
    click(button(holder, "应用"));

    const applied = appliedSettings(onApply);
    expect(applied.prices).toContainEqual({ cardId: 900001, price: 300 });
    expect(applied.prices).toContainEqual({ cardId: 900002, price: 500 });
    expect(applied.prices).toContainEqual({ cardId: 777777, price: 80 });
  });

  it("rejects mixed random and regular bulk enablement and preserves unknown prices", () => {
    const initial = createDefaultMosaSettings();
    initial.prices.push({ cardId: 777777, price: 80 });
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    click(holder.querySelector('input[aria-label="选择随机卡牌用于批量操作"]'));
    click(holder.querySelector('input[aria-label="选择轻微之速用于批量操作"]'));
    expect(holder.querySelector('[role="alert"]')?.textContent).toContain("不可同时批量启用");
    expect(button(holder, "批量启用").disabled).toBe(true);

    click(holder.querySelector('input[aria-label="选择轻微之速用于批量操作"]'));
    click(button(holder, "批量启用"));
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="启用随机卡牌"]')?.checked).toBe(true);
    expect(holder.querySelector<HTMLInputElement>('input[aria-label="启用轻微之速"]')?.checked).toBe(false);
    click(button(holder, "应用"));

    const applied = appliedSettings(onApply);
    expect(applied.prices.filter((entry) => entry.cardId === 0 || entry.cardId >= 900001)).toEqual([
      { cardId: 0, price: 0 },
    ]);
    expect(applied.prices).toContainEqual({ cardId: 777777, price: 80 });
  });

  it("makes random and normal cards exclusive while preserving unknown prices", () => {
    const initial = createDefaultMosaSettings();
    initial.prices.push({ cardId: 777777, price: 80 });
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    click(holder.querySelector('[data-mosa-card-id="0"] input[type="checkbox"]'));
    expect(holder.querySelector<HTMLInputElement>('[data-mosa-card-id="0"] input[type="checkbox"]')?.checked).toBe(true);
    expect(holder.querySelector<HTMLInputElement>('[data-mosa-card-id="900001"] input[type="checkbox"]')?.checked).toBe(false);
    setNumber(numberInput(holder, "随机卡牌价格"), 123);
    click(button(holder, "应用"));

    const applied = appliedSettings(onApply);
    expect(applied.prices.filter((entry) => entry.cardId === 0 || entry.cardId >= 900001)).toEqual([
      { cardId: 0, price: 120 },
    ]);
    expect(applied.prices).toContainEqual({ cardId: 777777, price: 80 });
    expect(initial.prices.some((entry) => entry.cardId === 0)).toBe(false);
    expect(initial.prices.filter((entry) => entry.cardId >= 900001)).toHaveLength(44);
  });

  it("shows converted attributes and writes their stored values only on apply", () => {
    const initial = createDefaultMosaSettings();
    initial.attributes.push({ attributeId: 999, value: 12.5 });
    initial.trailing.push(42.25);
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    click(holder.querySelector('[data-mosa-tab="income"]'));
    expect(numberInput(holder, "助攻角色系数Z（助攻经济=击杀角色经济*Z）").valueAsNumber).toBe(33);
    setNumber(numberInput(holder, "助攻角色系数Z（助攻经济=击杀角色经济*Z）"), 47);
    expect(onApply).not.toHaveBeenCalled();

    click(holder.querySelector('[data-mosa-tab="general"]'));
    setNumber(numberInput(holder, "复活时长参数X设置（复活时长：X+游戏对局时长/Y）"), 27);
    click(button(holder, "应用"));

    const applied = appliedSettings(onApply);
    expect(applied.attributes.find((entry) => entry.attributeId === 5)?.value).toBeCloseTo(0.47, 6);
    expect(applied.attributes.find((entry) => entry.attributeId === 9)?.value).toBe(25);
    expect(applied.attributes).toContainEqual({ attributeId: 999, value: 12.5 });
    expect(applied.trailing).toEqual([42.25]);
    expect(initial.attributes.find((entry) => entry.attributeId === 5)?.value).toBe(0.33);
  });

  it("keeps values above the native recommendations and displays the old ranges as guidance", () => {
    const initial = createDefaultMosaSettings();
    initial.prices[0].price = 12_000;
    initial.attributes.find((entry) => entry.attributeId === 1)!.value = 25_000;
    initial.attributes.find((entry) => entry.attributeId === 5)!.value = 2.5;
    initial.levels = [{ expRequired: 5_000, bonusMaxHealth: 2_000, bonusAttack: 3 }];
    initial.roleMultipliers = [{ roleId: 101, health: 4, attack: 5 }];
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    expect(numberInput(holder, "轻微之速价格").valueAsNumber).toBe(12_000);
    expect(numberInput(holder, "轻微之速价格").max).toBe(String(MOSA_INT32_MAX));
    expect(holder.querySelector('[data-mosa-card-id="900001"]')?.textContent).toContain("推荐范围：0–9000");

    click(holder.querySelector('[data-mosa-tab="income"]'));
    expect(numberInput(holder, "初始经济").valueAsNumber).toBe(25_000);
    expect(numberInput(holder, "初始经济").max).toBe(String(MOSA_FLOAT32_MAX));
    expect(numberInput(holder, "助攻角色系数Z（助攻经济=击杀角色经济*Z）").valueAsNumber).toBe(250);
    expect(numberInput(holder, "助攻角色系数Z（助攻经济=击杀角色经济*Z）").max)
      .toBe(String(MOSA_FLOAT32_MAX / 0.01));
    expect(holder.querySelector('[data-mosa-attribute-id="1"]')?.textContent).toContain("推荐范围：0–10000");

    click(holder.querySelector('[data-mosa-tab="experience"]'));
    expect(numberInput(holder, "等级 2 所需经验").valueAsNumber).toBe(5_000);
    expect(numberInput(holder, "等级 2 每级提升生命上限").valueAsNumber).toBe(2_000);
    expect(numberInput(holder, "等级 2 每级提升伤害百分比").valueAsNumber).toBe(300);
    expect(numberInput(holder, "等级 2 每级提升伤害百分比").max).toBe(String(MOSA_FLOAT32_MAX * 100));
    expect(holder.querySelector('[data-mosa-role-index="0"] .mosa-role-name')?.textContent)
      .toBe("米雪儿·李（ID 101）");
    expect(numberInput(holder, "角色 101 血量成长权重").valueAsNumber).toBe(400);

    setNumber(numberInput(holder, "等级 2 所需经验"), 6_000);
    setNumber(numberInput(holder, "等级 2 每级提升生命上限"), 3_000);
    setNumber(numberInput(holder, "等级 2 每级提升伤害百分比"), 350);
    setNumber(numberInput(holder, "角色 101 血量成长权重"), 450);
    click(button(holder, "应用"));

    const applied = appliedSettings(onApply);
    expect(applied.levels[0]).toEqual({ expRequired: 6_000, bonusMaxHealth: 3_000, bonusAttack: 3.5 });
    expect(applied.roleMultipliers[0].health).toBe(4.5);
    expect(() => encodeMosaSettings(applied)).not.toThrow();
  });

  it("accepts every storage type's maximum without producing an invalid encoding", () => {
    const initial = createDefaultMosaSettings();
    initial.levels = [{
      expRequired: 10,
      bonusMaxHealth: 0,
      bonusAttack: 0,
    }];
    initial.roleMultipliers = [{ roleId: 101, health: 1, attack: 1 }];
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    setNumber(numberInput(holder, "轻微之速价格"), MOSA_INT32_MAX);
    expect(numberInput(holder, "轻微之速价格").valueAsNumber).toBe(MOSA_INT32_MAX);
    click(holder.querySelector('[data-mosa-tab="income"]'));
    setNumber(numberInput(holder, "初始经济"), MOSA_FLOAT32_MAX);
    setNumber(numberInput(holder, "助攻角色系数Z（助攻经济=击杀角色经济*Z）"), MOSA_FLOAT32_MAX / 0.01);
    expect(numberInput(holder, "初始经济").valueAsNumber).toBe(MOSA_FLOAT32_MAX);
    expect(numberInput(holder, "助攻角色系数Z（助攻经济=击杀角色经济*Z）").valueAsNumber)
      .toBe(MOSA_FLOAT32_MAX / 0.01);
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    setNumber(numberInput(holder, "等级 2 所需经验"), MOSA_INT32_MAX);
    setNumber(numberInput(holder, "等级 2 每级提升生命上限"), MOSA_FLOAT32_MAX);
    setNumber(numberInput(holder, "等级 2 每级提升伤害百分比"), MOSA_FLOAT32_MAX * 100);
    setNumber(numberInput(holder, "角色 101 血量成长权重"), MOSA_FLOAT32_MAX * 100);
    setNumber(numberInput(holder, "角色 101 伤害成长权重"), MOSA_FLOAT32_MAX * 100);
    expect(numberInput(holder, "等级 2 所需经验").valueAsNumber).toBe(MOSA_INT32_MAX);
    expect(numberInput(holder, "等级 2 每级提升生命上限").valueAsNumber).toBe(MOSA_FLOAT32_MAX);
    expect(numberInput(holder, "等级 2 每级提升伤害百分比").valueAsNumber).toBe(MOSA_FLOAT32_MAX * 100);
    click(button(holder, "应用"));

    const applied = appliedSettings(onApply);
    expect(applied.attributes.find((entry) => entry.attributeId === 1)?.value).toBe(MOSA_FLOAT32_MAX);
    expect(applied.attributes.find((entry) => entry.attributeId === 5)?.value).toBe(MOSA_FLOAT32_MAX);
    expect(applied.levels[0]).toEqual({
      expRequired: MOSA_INT32_MAX,
      bonusMaxHealth: MOSA_FLOAT32_MAX,
      bonusAttack: MOSA_FLOAT32_MAX,
    });
    expect(applied.roleMultipliers[0]).toEqual({
      roleId: 101,
      health: MOSA_FLOAT32_MAX,
      attack: MOSA_FLOAT32_MAX,
    });
    expect(() => encodeMosaSettings(applied)).not.toThrow();
  });

  it("keeps multi-digit typing intact until blur, then snaps once", () => {
    const { holder } = mount();
    click(holder.querySelector('[data-mosa-tab="income"]'));
    const input = numberInput(holder, "初始经济");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) throw new Error("missing native input value setter");

    input.focus();
    for (const text of ["7", "75", "750"]) {
      act(() => {
        setter.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(input.value).toBe(text);
    }
    act(() => input.blur());
    expect(numberInput(holder, "初始经济").valueAsNumber).toBe(750);
  });

  it("round-trips experience percentages and blocks duplicate role IDs", () => {
    const initial = createDefaultMosaSettings();
    initial.levels = [{ expRequired: 100, bonusMaxHealth: 50, bonusAttack: 0.25 }];
    initial.roleMultipliers = [
      { roleId: 101, health: 1, attack: 1.2 },
      { roleId: 20, health: 0.8, attack: 0.9 },
    ];
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    click(holder.querySelector('[data-mosa-tab="experience"]'));
    const levelHeading = holder.querySelector(".mosa-level-table .mosa-table-head")?.textContent;
    const roleHeading = holder.querySelector(".mosa-role-table .mosa-table-head")?.textContent;
    expect(levelHeading).toContain("每级提升生命上限");
    expect(levelHeading).toContain("每级提升伤害百分比");
    expect(roleHeading).toContain("血量成长权重");
    expect(roleHeading).toContain("伤害成长权重");
    expect(holder.querySelector('[data-mosa-level-index="0"] strong')?.textContent).toBe("Lv.2");
    expect(holder.querySelector('[data-mosa-role-index="0"] .mosa-role-name')?.textContent)
      .toBe("米雪儿·李（ID 101）");
    expect(holder.querySelector('[data-mosa-role-index="0"] .mosa-role-name')?.classList.contains("is-idle"))
      .toBe(true);
    expect(holder.querySelector('[data-mosa-role-index="1"] .mosa-role-name')?.textContent)
      .toBe("未知角色（ID 20）");
    expect(numberInput(holder, "等级 2 每级提升生命上限").valueAsNumber).toBe(50);
    expect(numberInput(holder, "等级 2 每级提升伤害百分比").valueAsNumber).toBe(25);
    expect(numberInput(holder, "等级 2 每级提升伤害百分比")
      .closest(".mosa-number-control")?.querySelector(".mosa-number-suffix")?.textContent).toBe("%");
    setNumber(numberInput(holder, "等级 2 每级提升伤害百分比"), 175);
    setNumber(numberInput(holder, "角色 101 血量成长权重"), 150);
    setNumber(numberInput(holder, "第 2 行角色 ID"), 101);

    expect(holder.querySelector('[role="alert"]')?.textContent).toContain("角色 ID 不可重复");
    expect(button(holder, "应用").disabled).toBe(true);
    setNumber(numberInput(holder, "第 2 行角色 ID"), 30);
    expect(holder.querySelector('[role="alert"]')).toBeNull();
    expect(button(holder, "应用").disabled).toBe(false);

    click(button(holder, "新增等级"));
    expect(holder.querySelectorAll("[data-mosa-level-index]")).toHaveLength(2);
    click(button(holder, "应用"));

    const applied = appliedSettings(onApply);
    expect(applied.levels[0].bonusAttack).toBe(1.75);
    expect(applied.levels[1]).toEqual({ expRequired: 10, bonusMaxHealth: 0, bonusAttack: 0 });
    expect(applied.roleMultipliers[0].health).toBe(1.5);
    expect(applied.roleMultipliers[1].roleId).toBe(30);
  });

  it("selects localized role suggestions by click without writing search text", () => {
    const initial = createDefaultMosaSettings();
    initial.roleMultipliers = [{ roleId: 1, health: 1, attack: 1 }];
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    const input = holder.querySelector<HTMLInputElement>('input[role="combobox"][aria-label="第 1 行角色 ID"]');
    if (!input) throw new Error("missing role combobox");

    act(() => input.focus());
    setText(input, "米雪");
    expect(holder.querySelector(".mosa-role-name")?.classList.contains("is-idle")).toBe(false);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const listbox = document.getElementById(input.getAttribute("aria-controls") ?? "");
    expect(listbox?.getAttribute("role")).toBe("listbox");
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((candidate) => candidate.textContent?.includes("米雪儿·李") && candidate.textContent?.includes("ID 101"));
    expect(option).toBeDefined();
    click(option ?? null);

    expect(input.value).toBe("米雪儿·李（ID 101）");
    expect(holder.querySelector(".mosa-role-name")?.textContent).toBe("米雪儿·李（ID 101）");
    expect(holder.querySelector(".mosa-role-name")?.classList.contains("is-idle")).toBe(true);
    click(button(holder, "应用"));
    expect(appliedSettings(onApply).roleMultipliers[0].roleId).toBe(101);
  });

  it("keeps touch selection alive across pointerdown and input blur", () => {
    const initial = createDefaultMosaSettings();
    initial.roleMultipliers = [{ roleId: 1, health: 1, attack: 1 }];
    const { holder } = mount({ initial });
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    const input = holder.querySelector<HTMLInputElement>('input[role="combobox"]');
    if (!input) throw new Error("missing role combobox");
    act(() => input.focus());
    setText(input, "奥黛");
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((candidate) => candidate.textContent?.includes("奥黛丽"));
    if (!option) throw new Error("missing role option");

    act(() => {
      const pointerDown = new Event("pointerdown", { bubbles: true, cancelable: true });
      Object.defineProperty(pointerDown, "pointerType", { value: "touch" });
      option.dispatchEvent(pointerDown);
      input.blur();
    });
    expect(document.querySelector('[data-mosa-role-options="true"]')?.getAttribute("data-input-mode")).toBe("touch");
    expect(document.body.contains(option)).toBe(true);
    click(option);
    expect(input.value).toBe("奥黛丽（ID 105）");
  });

  it("supports keyboard selection, direct unknown IDs, Tab, and Escape", () => {
    const initial = createDefaultMosaSettings();
    initial.roleMultipliers = [{ roleId: 1, health: 1, attack: 1 }];
    const onApply = vi.fn();
    const onClose = vi.fn();
    const { holder } = mount({ initial, onApply, onClose });
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    const input = holder.querySelector<HTMLInputElement>('input[role="combobox"]');
    if (!input) throw new Error("missing role combobox");

    act(() => input.focus());
    setText(input, "玛");
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true,
    })));
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", bubbles: true, cancelable: true,
    })));
    expect(input.value).toBe("玛拉（ID 122）");

    setText(input, "10");
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    expect(holder.querySelector(".mosa-role-search-status")?.textContent).toContain("未知角色（ID 10）");
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "ArrowDown", code: "ArrowDown", bubbles: true, cancelable: true,
    })));
    expect(input.getAttribute("aria-activedescendant")).not.toBeNull();
    expect(holder.querySelector(".mosa-role-search-status")?.textContent).toContain("ID 101");
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", bubbles: true, cancelable: true,
    })));
    expect(input.value).toBe("米雪儿·李（ID 101）");

    setText(input, "777777");
    const tab = new KeyboardEvent("keydown", {
      key: "Tab", code: "Tab", bubbles: true, cancelable: true,
    });
    act(() => input.dispatchEvent(tab));
    expect(tab.defaultPrevented).toBe(false);
    expect(input.value).toBe("未知角色（ID 777777）");

    setText(input, "不会写回的搜索");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    })));
    expect(onClose).not.toHaveBeenCalled();
    expect(input.value).toBe("未知角色（ID 777777）");
    expect(input.getAttribute("aria-expanded")).toBe("false");

    click(button(holder, "应用"));
    expect(appliedSettings(onApply).roleMultipliers[0].roleId).toBe(777777);
  });

  it("does not commit or close the role combobox while an IME composition is active", () => {
    const initial = createDefaultMosaSettings();
    initial.roleMultipliers = [{ roleId: 1, health: 1, attack: 1 }];
    const onClose = vi.fn();
    const { holder } = mount({ initial, onClose });
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    const input = holder.querySelector<HTMLInputElement>('input[role="combobox"]');
    if (!input) throw new Error("missing role combobox");
    act(() => input.focus());
    setText(input, "米雪");

    act(() => input.dispatchEvent(new Event("compositionstart", { bubbles: true })));
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", bubbles: true, cancelable: true,
    })));
    expect(input.value).toBe("米雪");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(onClose).not.toHaveBeenCalled();

    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    })));
    expect(input.value).toBe("米雪");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(onClose).not.toHaveBeenCalled();
    act(() => input.dispatchEvent(new Event("compositionend", { bubbles: true })));
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", bubbles: true, cancelable: true,
    })));
    expect(input.value).toBe("米雪儿·李（ID 101）");
  });

  it("restores the committed role after clearing, an unmatched name, or blur", () => {
    const initial = createDefaultMosaSettings();
    initial.roleMultipliers = [{ roleId: 205, health: 1, attack: 1 }];
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    const input = holder.querySelector<HTMLInputElement>('input[role="combobox"]');
    if (!input) throw new Error("missing role combobox");

    act(() => input.focus());
    setText(input, "");
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", bubbles: true, cancelable: true,
    })));
    expect(holder.querySelector(".mosa-role-name")?.textContent).toBe("加拉蒂亚（ID 205）");
    act(() => input.blur());
    expect(input.value).toBe("加拉蒂亚（ID 205）");
    act(() => input.focus());
    setText(input, "没有这个角色");
    act(() => input.blur());
    expect(input.value).toBe("加拉蒂亚（ID 205）");

    click(button(holder, "应用"));
    expect(appliedSettings(onApply).roleMultipliers[0].roleId).toBe(205);
  });

  it("adds unused known roles first and resets a reused row after deletion", () => {
    const initial = createDefaultMosaSettings();
    const { holder } = mount({ initial });
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    click(button(holder, "新增角色"));
    click(button(holder, "新增角色"));
    const inputs = [...holder.querySelectorAll<HTMLInputElement>('input[role="combobox"]')];
    expect(inputs.map((input) => input.value)).toEqual([
      "米雪儿·李（ID 101）",
      "奥黛丽（ID 105）",
    ]);

    act(() => inputs[0].focus());
    setText(inputs[0], "玛");
    expect(document.querySelector('[data-mosa-role-options="true"]')).not.toBeNull();
    click(holder.querySelector('button[aria-label="删除角色 101"]'));
    const remaining = holder.querySelector<HTMLInputElement>('input[role="combobox"]');
    expect(remaining?.value).toBe("奥黛丽（ID 105）");
    expect(remaining?.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[data-mosa-role-options="true"]')).toBeNull();
  });

  it("positions the role list inside the visual viewport used by mobile keyboards", () => {
    const originalViewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
    const visualViewport = {
      offsetLeft: 40,
      offsetTop: 30,
      width: 320,
      height: 240,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: visualViewport,
    });
    try {
      const initial = createDefaultMosaSettings();
      initial.roleMultipliers = [{ roleId: 101, health: 1, attack: 1 }];
      const { holder } = mount({ initial });
      click(holder.querySelector('[data-mosa-tab="experience"]'));
      const input = holder.querySelector<HTMLInputElement>('input[role="combobox"]');
      if (!input) throw new Error("missing role combobox");
      input.getBoundingClientRect = () => ({
        x: 330,
        y: 220,
        left: 330,
        right: 430,
        top: 220,
        bottom: 250,
        width: 100,
        height: 30,
        toJSON: () => ({}),
      });
      act(() => input.focus());

      const popup = document.querySelector<HTMLElement>('[data-mosa-role-options="true"]');
      expect(popup?.style.left).toBe("92px");
      expect(popup?.style.top).toBe("38px");
      expect(popup?.style.maxHeight).toBe("178px");
      expect(visualViewport.addEventListener).toHaveBeenCalledWith("resize", expect.any(Function));
      expect(visualViewport.addEventListener).toHaveBeenCalledWith("scroll", expect.any(Function));
    } finally {
      while (roots.length) act(() => roots.pop()?.unmount());
      document.body.replaceChildren();
      if (originalViewport) Object.defineProperty(window, "visualViewport", originalViewport);
      else Reflect.deleteProperty(window, "visualViewport");
    }
  });

  it("drops an unfinished query when the settings dialog closes and reopens", () => {
    const initial = createDefaultMosaSettings();
    initial.roleMultipliers = [{ roleId: 101, health: 1, attack: 1 }];
    const { holder, root, props } = mount({ initial });
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    const input = holder.querySelector<HTMLInputElement>('input[role="combobox"]');
    if (!input) throw new Error("missing role combobox");
    act(() => input.focus());
    setText(input, "未完成查询");

    act(() => root.render(createElement(TowerModuleSettingsDialog, { ...props, open: false })));
    expect(document.querySelector('[data-mosa-role-options="true"]')).toBeNull();
    act(() => root.render(createElement(TowerModuleSettingsDialog, { ...props, open: true })));
    click(holder.querySelector('[data-mosa-tab="experience"]'));
    expect(holder.querySelector<HTMLInputElement>('input[role="combobox"]')?.value)
      .toBe("米雪儿·李（ID 101）");
  });

  it("caps the level table at 30 while keeping rows removable", () => {
    const initial = createDefaultMosaSettings();
    initial.levels = Array.from({ length: 30 }, (_, index) => ({
      expRequired: (index + 1) * 10,
      bonusMaxHealth: 0,
      bonusAttack: 0,
    }));
    const { holder } = mount({ initial });

    click(holder.querySelector('[data-mosa-tab="experience"]'));
    expect(holder.querySelectorAll("[data-mosa-level-index]")).toHaveLength(30);
    expect(button(holder, "新增等级").disabled).toBe(true);

    click(holder.querySelector('button[aria-label="删除等级 2"]'));
    expect(holder.querySelectorAll("[data-mosa-level-index]")).toHaveLength(29);
    expect(button(holder, "新增等级").disabled).toBe(false);
    click(button(holder, "新增等级"));
    expect(holder.querySelectorAll("[data-mosa-level-index]")).toHaveLength(30);
  });

  it("bubbles the current help binding while containing viewport keys", () => {
    const previousBindings = useShortcutStore.getState().bindings;
    useShortcutStore.setState({
      bindings: {
        ...previousBindings,
        help: [{ code: "F8", primary: false, alt: false, shift: false }],
      },
    });
    const { holder } = mount();
    const received: string[] = [];
    const onWindowKeyDown = (event: KeyboardEvent): void => { received.push(event.code); };
    window.addEventListener("keydown", onWindowKeyDown);

    try {
      const dialog = holder.querySelector('[data-tower-module-settings="true"]');
      act(() => dialog?.dispatchEvent(new KeyboardEvent("keydown", {
        key: "F8", code: "F8", bubbles: true, cancelable: true,
      })));
      act(() => dialog?.dispatchEvent(new KeyboardEvent("keydown", {
        key: "w", code: "KeyW", bubbles: true, cancelable: true,
      })));

      expect(received).toEqual(["F8"]);
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
      useShortcutStore.setState({ bindings: previousBindings });
    }
  });

  it("leaves Escape to the shortcut help dialog when it is the top layer", () => {
    const onClose = vi.fn();
    mount({ onClose });
    const help = document.body.appendChild(document.createElement("section"));
    help.dataset.shortcutHelp = "true";

    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    })));
    expect(onClose).not.toHaveBeenCalled();

    help.remove();
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    })));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("cycles Tab inside the modal and blocks keys from escaped focus", () => {
    const underlay = document.body.appendChild(document.createElement("button"));
    underlay.textContent = "底层按钮";
    const { holder } = mount();
    const dialog = holder.querySelector<HTMLElement>('[data-tower-module-settings="true"]');
    if (!dialog) throw new Error("missing dialog");
    const controls = [...dialog.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled])")];
    const first = controls[0];
    const last = controls.at(-1);
    if (!first || !last) throw new Error("missing focusable controls");

    last.focus();
    act(() => last.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Tab", code: "Tab", bubbles: true, cancelable: true,
    })));
    expect(document.activeElement).toBe(first);

    act(() => first.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Tab", code: "Tab", shiftKey: true, bubbles: true, cancelable: true,
    })));
    expect(document.activeElement).toBe(last);

    underlay.focus();
    const outside = new KeyboardEvent("keydown", {
      key: "Enter", code: "Enter", bubbles: true, cancelable: true,
    });
    act(() => underlay.dispatchEvent(outside));
    expect(outside.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(dialog);
  });

  it("keeps the draft open when persistence reports failure", () => {
    const onClose = vi.fn();
    const { holder } = mount({ onApply: () => false, onClose });

    click(button(holder, "应用"));

    expect(onClose).not.toHaveBeenCalled();
    expect(holder.querySelector('[data-tower-module-settings="true"]')).not.toBeNull();
  });

  it("requires malformed random and specified card modes to be resolved", () => {
    const initial = createDefaultMosaSettings();
    initial.prices.push({ cardId: 0, price: 0 });
    const onApply = vi.fn();
    const { holder } = mount({ initial, onApply });

    expect(holder.querySelector('[role="alert"]')?.textContent).toContain("不可同时启用");
    expect(button(holder, "应用").disabled).toBe(true);
    click(holder.querySelector('[data-mosa-card-id="0"] input[type="checkbox"]'));
    expect(holder.querySelector('[role="alert"]')).toBeNull();
    expect(button(holder, "应用").disabled).toBe(false);
  });

  it("discards through cancel, Escape, and the backdrop", () => {
    const cancelApply = vi.fn();
    const cancelClose = vi.fn();
    const cancel = mount({ onApply: cancelApply, onClose: cancelClose });
    click(button(cancel.holder, "取消"));
    expect(cancelClose).toHaveBeenCalledOnce();
    expect(cancelApply).not.toHaveBeenCalled();

    while (roots.length) act(() => roots.pop()?.unmount());
    document.body.replaceChildren();
    const escapeApply = vi.fn();
    const escapeClose = vi.fn();
    mount({ onApply: escapeApply, onClose: escapeClose });
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    })));
    expect(escapeClose).toHaveBeenCalledOnce();
    expect(escapeApply).not.toHaveBeenCalled();

    while (roots.length) act(() => roots.pop()?.unmount());
    document.body.replaceChildren();
    const backdropApply = vi.fn();
    const backdropClose = vi.fn();
    const backdrop = mount({ onApply: backdropApply, onClose: backdropClose });
    act(() => backdrop.holder.querySelector(".tower-module-settings-backdrop")?.dispatchEvent(
      new MouseEvent("mousedown", { button: 0, bubbles: true }),
    ));
    expect(backdropClose).toHaveBeenCalledOnce();
    expect(backdropApply).not.toHaveBeenCalled();
  });
});
