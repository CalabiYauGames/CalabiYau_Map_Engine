import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemAttribute } from "../api/contracts";
import type { EditorActor } from "../editor/actors";
import { SelectionParametersDialog, type SelectionParametersDialogProps } from "../ui/editor/SelectionParametersDialog";
import { FLOAT32_MAX, isFiniteFloat32 } from "../ui/editor/ParameterSection";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];
const item = { id: 77, name: "测试机关", customProperty: [101], customDefaults: [10] };
const attribute: ItemAttribute = {
  id: 101,
  name: "Power",
  description: "强度",
  kind: 1,
  conversionRate: 1,
  default: 10,
  min: 0,
  max: 100,
  step: 5,
  options: [],
};

const MINION_PROPERTY_IDS = [10, 17, 18, 19, 20, 21, 22, 23, 24, 25, 27, 30, 31, 32, 33, 35, 36];
const MINION_DEFAULTS = [3, 1, 30, 1, 0, 1, 1, 0, 0, 1, 1, 30, 0, 30, 0, 0.75, 1000];
const meleeMinionItem = {
  id: 140,
  name: "近战小兵出生点",
  customProperty: MINION_PROPERTY_IDS,
  customDefaults: MINION_DEFAULTS,
};
const rangedMinionItem = {
  id: 142,
  name: "远程小兵出生点",
  customProperty: MINION_PROPERTY_IDS,
  customDefaults: MINION_DEFAULTS,
};
const minionAttributes: readonly ItemAttribute[] = [
  { ...attribute, id: 10, name: "TurretTargetCamp", description: "归属阵营", kind: 2, default: 3, min: 1, max: 3, step: 1, options: [
    { value: 1, label: "红方" }, { value: 2, label: "蓝方" }, { value: 3, label: "中立" },
  ] },
  { ...attribute, id: 17, name: "RefreshInterval", description: "每波刷新间隔", default: 1, min: 1, max: 1000, step: 1 },
  { ...attribute, id: 18, name: "InitialDelay", description: "第一波生成的起始延迟", default: 30, min: 0, max: 1000, step: 10 },
  { ...attribute, id: 19, name: "EachMinionNum", description: "每波小兵数量", default: 1, min: 1, max: 20, step: 1 },
  { ...attribute, id: 20, name: "MaxTurn", description: "最大波数", default: 0, min: 0, max: 50, step: 1 },
  { ...attribute, id: 21, name: "InitialAttack", description: "基础攻击系数", default: 1, min: 1, max: 50, step: 1 },
  { ...attribute, id: 22, name: "InitialHealth", description: "血量系数", default: 1, min: 1, max: 50, step: 1 },
  { ...attribute, id: 23, name: "EachMinionAttack", description: "每波攻击", conversionRate: 0.1, default: 0, min: 0, max: 10, step: 1 },
  { ...attribute, id: 24, name: "EachMinionHealth", description: "每波生命", conversionRate: 0.1, default: 0, min: 0, max: 10, step: 1 },
  { ...attribute, id: 25, name: "InitialSpeed", description: "基础移速", default: 1, min: 1, max: 5, step: 1 },
  { ...attribute, id: 27, name: "RefreshType", description: "刷新类型", kind: 2, default: 1, min: 1, max: 2, step: 1, options: [
    { value: 1, label: "按时刷新" }, { value: 2, label: "上波全死亡才刷新" },
  ] },
  { ...attribute, id: 30, name: "BeKillGold", description: "击杀经济", default: 30, min: 0, max: 3000, step: 10 },
  { ...attribute, id: 31, name: "EachMinionGold", description: "每波经济", conversionRate: 0.1, default: 0, min: 0, max: 20, step: 1 },
  { ...attribute, id: 32, name: "BeKillExp", description: "击杀经验", default: 30, min: 0, max: 3000, step: 10 },
  { ...attribute, id: 33, name: "EachMinionExp", description: "每波经验", conversionRate: 0.1, default: 0, min: 0, max: 20, step: 1 },
  { ...attribute, id: 35, name: "MinionScale", description: "小兵体型", conversionRate: 0.01, default: 0.75, min: 50, max: 200, step: 5 },
  { ...attribute, id: 36, name: "SearchRevengeRange", description: "索敌范围", conversionRate: 100, default: 1000, min: 8, max: 100, step: 1 },
];

const MINION_DRAFT = [3, 1, 30, 1, 0, 2, 3, 0.1, 0.2, 4, 1, 30, 0.1, 40, 0.2, 0.75, 1000];
const MODE_BASE_DRAFT = [...MINION_DRAFT];
MODE_BASE_DRAFT[6] = 1;

function actor(id: number): EditorActor {
  return {
    id,
    actorId: id + 100,
    itemId: item.id,
    color: null,
    params: [10],
    transform: { mode: 1, cell: [id, 0, 0], rotationIndex: 0 },
  };
}

function mount(overrides: Partial<SelectionParametersDialogProps> = {}) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  const props: SelectionParametersDialogProps = {
    open: true,
    item,
    actors: [actor(7), actor(9)],
    gameMode: 13,
    attributeFor: (id) => id === attribute.id ? attribute : null,
    draft: [10],
    onDraftChange: vi.fn(),
    onApply: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  act(() => root.render(createElement(SelectionParametersDialog, props)));
  return { holder, props };
}

function mountControlledMinion(
  initialDraft: readonly number[],
  minionItem: typeof meleeMinionItem | typeof rangedMinionItem = meleeMinionItem,
  gameMode = 13,
) {
  const holder = document.body.appendChild(document.createElement("div"));
  const root = createRoot(holder);
  roots.push(root);
  function ControlledDialog() {
    const [draft, setDraft] = useState([...initialDraft]);
    return createElement(SelectionParametersDialog, {
      open: true,
      item: minionItem,
      actors: [{ ...actor(7), itemId: minionItem.id, params: [...initialDraft] }],
      gameMode,
      attributeFor: (id: number) => minionAttributes.find((candidate) => candidate.id === id) ?? null,
      draft,
      onDraftChange: setDraft,
      onApply: vi.fn(),
      onClose: vi.fn(),
    });
  }
  act(() => root.render(createElement(ControlledDialog)));
  return holder;
}

function minionStat(holder: HTMLElement, stat: string): HTMLElement {
  const row = holder.querySelector<HTMLElement>(`[data-minion-stat="${stat}"]`);
  if (!row) throw new Error(`missing minion stat: ${stat}`);
  return row;
}

function textButton(holder: HTMLElement, text: string): HTMLButtonElement {
  const button = [...holder.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
  if (!button) throw new Error(`missing button: ${text}`);
  return button;
}

afterEach(() => {
  while (roots.length) act(() => roots.pop()?.unmount());
  document.body.replaceChildren();
});

describe("selection parameter dialog", () => {
  it("shows the frozen item and stages controls without writing actors", () => {
    const onDraftChange = vi.fn();
    const onApply = vi.fn();
    const { holder } = mount({ onDraftChange, onApply });

    expect(holder.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe("true");
    expect(holder.textContent).toContain("测试机关 · 2 个物件");
    expect(holder.textContent).toContain("强度");
    expect(holder.querySelector("[data-minion-calculated-values]")).toBeNull();
    const increase = holder.querySelector<HTMLButtonElement>('button[title="加 5"]');
    act(() => increase?.click());

    expect(onDraftChange).toHaveBeenCalledWith([15]);
    expect(onApply).not.toHaveBeenCalled();
  });

  it("shows the complete melee profile above the parameters and updates calculated values", () => {
    const holder = mountControlledMinion(MINION_DRAFT);
    const summary = holder.querySelector<HTMLElement>("[data-minion-calculated-values]");
    const parameterSection = holder.querySelector<HTMLElement>(".selection-parameters-body > .inspector-section:last-child");
    if (!summary || !parameterSection) throw new Error("missing minion parameter sections");

    expect(summary.textContent).toContain("当前战斗数值 · 近战");
    expect(summary.textContent).toContain("无限团竞 · 出生点配置推算");
    expect(summary.textContent).toContain("Role 513");
    expect(minionStat(holder, "health").querySelector("small")?.textContent).toContain("130");
    expect(minionStat(holder, "health").querySelector("small")?.textContent).toContain("初始生命 3");
    expect(minionStat(holder, "health").querySelector("output")?.textContent).toBe("390");
    expect(minionStat(holder, "armor").querySelector(".minion-stat-static")?.textContent).toBe("80");
    expect(minionStat(holder, "normal-attack").querySelector("small")?.textContent).toBe("每段模板 30 × 伤害倍率 1x × 初始攻击 2");
    expect(minionStat(holder, "normal-attack").querySelector("output")?.textContent).toBe("60 x 2 段");
    expect(minionStat(holder, "heavy-attack").querySelector(".minion-stat-static")?.textContent).toBe("50");
    expect(minionStat(holder, "standing-speed").querySelector("output")?.textContent).toBe("2160 cm/s (21.6 m/s)");
    expect(minionStat(holder, "running-speed").querySelector("output")?.textContent).toBe("2560 cm/s (25.6 m/s)");
    expect(minionStat(holder, "sprint-speed").querySelector("output")?.textContent).toBe("2800 cm/s (28 m/s)");
    expect(minionStat(holder, "scale").querySelector("output")?.textContent).toBe("75% (0.75x)");
    expect(minionStat(holder, "search-range").querySelector("output")?.textContent).toBe("10 m (1000 cm)");
    expect(minionStat(holder, "attack-interval").textContent).toContain("约 0.8 秒");
    expect(minionStat(holder, "normal-attack").querySelector("output")?.getAttribute("for")).toBe("param-5");
    expect(minionStat(holder, "heavy-attack").querySelector("output")).toBeNull();
    expect(minionStat(holder, "wave-health").textContent).toContain("390 / 416");
    expect(minionStat(holder, "wave-normal-attack").textContent).toContain("60 x 2 段 / 63 x 2 段");
    expect(holder.querySelector("[data-minion-mode-reference]")).toBeNull();
    expect(holder.querySelector('[data-minion-stat^="mode-"]')).toBeNull();
    expect(holder.textContent).not.toContain("模式角色初始化参考");
    expect(holder.textContent).not.toContain("未计入小兵结果");
    expect(holder.querySelector('[data-minion-stat="wave-gold"]')).toBeNull();
    expect(summary.compareDocumentPosition(parameterSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const healthInput = holder.querySelector<HTMLInputElement>("#param-6");
    const increase = healthInput?.parentElement?.querySelector<HTMLButtonElement>('button[title="加 1"]');
    if (!increase) throw new Error("missing health increase button");
    act(() => increase.click());
    expect(minionStat(holder, "health").querySelector("output")?.textContent).toBe("520");
  });

  it("shows the ranged profile without melee-only damage and with its exact attack interval", () => {
    const holder = mountControlledMinion(MINION_DRAFT, rangedMinionItem);

    expect(holder.textContent).toContain("当前战斗数值 · 远程");
    expect(holder.textContent).toContain("Role 511");
    expect(minionStat(holder, "health").querySelector("output")?.textContent).toBe("390");
    expect(minionStat(holder, "normal-attack").querySelector("output")?.textContent).toBe("60");
    expect(minionStat(holder, "sprint-speed").querySelector("output")?.textContent).toBe("2800 cm/s (28 m/s)");
    expect(minionStat(holder, "attack-interval").textContent).toContain("1 秒");
    expect(holder.querySelector('[data-minion-stat="heavy-attack"]')).toBeNull();
  });

  it("switches literal mode curve keys in the current health and armor values", () => {
    const holder = mountControlledMinion(MINION_DRAFT, meleeMinionItem, 15);
    const select = holder.querySelector<HTMLSelectElement>(".minion-curve-select select");
    if (!select) throw new Error("missing mode curve selector");

    expect(minionStat(holder, "health").querySelector("output")?.textContent).toBe("300");
    expect(minionStat(holder, "armor").querySelector(".minion-stat-static")?.textContent).toBe("40");
    expect(holder.querySelector("[data-minion-mode-reference]")).toBeNull();
    act(() => {
      select.value = "4";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(minionStat(holder, "health").querySelector("output")?.textContent).toBe("6900");
    expect(minionStat(holder, "armor").querySelector(".minion-stat-static")?.textContent).toBe("550");
    expect(holder.querySelector('[data-minion-stat^="mode-"]')).toBeNull();
  });

  it("uses mode 21 health and armor and falls back to the template for an unknown mode", () => {
    const pushTower = mountControlledMinion(MODE_BASE_DRAFT, meleeMinionItem, 21);
    const unknown = mountControlledMinion(MODE_BASE_DRAFT, meleeMinionItem, 999);

    expect(minionStat(pushTower, "health").querySelector("output")?.textContent).toBe("300");
    expect(minionStat(pushTower, "armor").querySelector(".minion-stat-static")?.textContent).toBe("500");
    expect(minionStat(unknown, "health").querySelector("output")?.textContent).toBe("100");
    expect(minionStat(unknown, "armor").querySelector(".minion-stat-static")?.textContent).toBe("100");
    expect(unknown.querySelector(".minion-curve-select")).toBeNull();
    expect(pushTower.querySelector("[data-minion-mode-reference]")).toBeNull();
    expect(unknown.querySelector("[data-minion-mode-reference]")).toBeNull();
  });

  it("calculates push-tower kill rewards for both unresolved wave offsets", () => {
    const holder = mountControlledMinion(MINION_DRAFT, meleeMinionItem, 21);

    expect(minionStat(holder, "wave-health").textContent).toContain("900 / 960");
    expect(minionStat(holder, "wave-gold").textContent).toContain("30 / 33");
    expect(minionStat(holder, "wave-experience").textContent).toContain("40 / 48");
    const nextWave = holder.querySelector<HTMLButtonElement>('button[title="下一波"]');
    if (!nextWave) throw new Error("missing next wave button");
    act(() => nextWave.click());
    expect(minionStat(holder, "wave-health").textContent).toContain("960 / 1020");
    expect(minionStat(holder, "wave-gold").textContent).toContain("33 / 36");
    expect(minionStat(holder, "wave-experience").textContent).toContain("48 / 56");
  });

  it("warns when a multi-selection started with different parameter arrays", () => {
    const secondDraft = [...MINION_DRAFT];
    secondDraft[6] = 5;
    const { holder } = mount({
      item: meleeMinionItem,
      actors: [
        { ...actor(7), itemId: 140, params: [...MINION_DRAFT] },
        { ...actor(9), itemId: 140, params: secondDraft },
      ],
      attributeFor: (id) => minionAttributes.find((candidate) => candidate.id === id) ?? null,
      draft: MINION_DRAFT,
    });

    expect(holder.textContent).toContain("当前预览以首个物件为基准");
  });

  it("applies the complete draft once to the frozen actor IDs, then closes", () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    const { holder } = mount({ draft: [35], onApply, onClose });

    act(() => textButton(holder, "应用").click());

    expect(onApply).toHaveBeenCalledOnce();
    expect(onApply).toHaveBeenCalledWith([7, 9], [35]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("preserves multi-digit typing until blur before snapping the G draft", () => {
    const onDraftChange = vi.fn();
    const { holder } = mount({ onDraftChange });
    const input = holder.querySelector<HTMLInputElement>("#param-0");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!input || !setter) throw new Error("missing parameter input");

    input.focus();
    for (const text of ["3", "37"]) {
      act(() => {
        setter.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(input.value).toBe(text);
      expect(onDraftChange).not.toHaveBeenCalled();
    }
    act(() => input.blur());
    expect(onDraftChange).toHaveBeenCalledOnce();
    expect(onDraftChange).toHaveBeenCalledWith([35]);
  });

  it.each([
    [140, "近战小兵出生点"],
    [142, "远程小兵出生点"],
  ] as const)("lets minion spawner %i exceed the recommended scalar maximum", (itemId, name) => {
    const onDraftChange = vi.fn();
    const { holder } = mount({
      item: { id: itemId, name, customProperty: [attribute.id], customDefaults: [attribute.default] },
      actors: [{ ...actor(7), itemId, params: [150] }],
      draft: [150],
      onDraftChange,
    });
    const input = holder.querySelector<HTMLInputElement>("#param-0");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!input || !setter) throw new Error("missing minion parameter input");

    expect(input.value).toBe("150");
    expect(Number(input.max)).toBe(FLOAT32_MAX);
    expect(holder.querySelector(".param-range")?.textContent).toBe("推荐范围：0 ~ 100");

    input.focus();
    act(() => {
      setter.call(input, "250");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => input.blur());
    expect(onDraftChange).toHaveBeenCalledWith([250]);
  });

  it("keeps a converted minion value finite at its serialized type limit", () => {
    const converted = { ...attribute, conversionRate: 0.1, min: 0, max: 10, step: 1 };
    const onDraftChange = vi.fn();
    const { holder } = mount({
      item: { id: 140, name: "近战小兵出生点", customProperty: [converted.id], customDefaults: [0] },
      actors: [{ ...actor(7), itemId: 140, params: [15] }],
      attributeFor: (id) => id === converted.id ? converted : null,
      draft: [15],
      onDraftChange,
    });
    const input = holder.querySelector<HTMLInputElement>("#param-0");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!input || !setter) throw new Error("missing converted minion parameter input");

    expect(input.value).toBe("150");
    expect(Number(input.max)).toBe(FLOAT32_MAX / 0.1);
    input.focus();
    act(() => {
      setter.call(input, input.max);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => input.blur());

    const stored = onDraftChange.mock.calls[0]?.[0]?.[0] as number | undefined;
    expect(stored).toBeDefined();
    expect(stored).toBeLessThanOrEqual(FLOAT32_MAX);
    expect(isFiniteFloat32(stored ?? Infinity)).toBe(true);
  });

  it("keeps ordinary item limits hard and does not label them as recommendations", () => {
    const { holder } = mount({ draft: [150] });
    const input = holder.querySelector<HTMLInputElement>("#param-0");
    expect(input?.value).toBe("100");
    expect(input?.max).toBe("100");
    expect(holder.querySelector(".param-range")?.textContent).toBe("0 ~ 100");
  });

  it("discards through Escape or the backdrop without applying", () => {
    const escapeClose = vi.fn();
    const escapeApply = vi.fn();
    mount({ onClose: escapeClose, onApply: escapeApply });
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    })));
    expect(escapeClose).toHaveBeenCalledOnce();
    expect(escapeApply).not.toHaveBeenCalled();

    while (roots.length) act(() => roots.pop()?.unmount());
    document.body.replaceChildren();
    const backdropClose = vi.fn();
    const backdropApply = vi.fn();
    const { holder } = mount({ onClose: backdropClose, onApply: backdropApply });
    const backdrop = holder.querySelector(".selection-parameters-backdrop");
    act(() => backdrop?.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true })));
    expect(backdropClose).toHaveBeenCalledOnce();
    expect(backdropApply).not.toHaveBeenCalled();
  });

  it("lets the global help shortcut pass through while blocking editor keys", () => {
    const { holder } = mount();
    const dialog = holder.querySelector<HTMLElement>('[data-selection-parameters="true"]');
    if (!dialog) throw new Error("missing dialog");
    const bubbled: string[] = [];
    const listener = (event: KeyboardEvent): void => { bubbled.push(event.code); };
    window.addEventListener("keydown", listener);

    act(() => dialog.dispatchEvent(new KeyboardEvent("keydown", {
      key: "F1", code: "F1", bubbles: true, cancelable: true,
    })));
    act(() => dialog.dispatchEvent(new KeyboardEvent("keydown", {
      key: "g", code: "KeyG", bubbles: true, cancelable: true,
    })));

    window.removeEventListener("keydown", listener);
    expect(bubbled).toEqual(["F1"]);
  });

  it("yields Escape and focus trapping to the help dialog above it", () => {
    const onClose = vi.fn();
    mount({ onClose });
    const help = document.body.appendChild(document.createElement("section"));
    help.dataset.shortcutHelp = "true";

    act(() => help.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    })));
    expect(onClose).not.toHaveBeenCalled();

    help.remove();
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Escape", code: "Escape", bubbles: true, cancelable: true,
    })));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not render for unsupported or empty frozen selections", () => {
    const unsupported = mount({ item: { ...item, customProperty: [] } });
    expect(unsupported.holder.querySelector('[role="dialog"]')).toBeNull();
  });
});
