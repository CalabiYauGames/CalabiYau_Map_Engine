import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShortcutStore } from "../state/shortcutStore";
import { useViewerStore } from "../state/viewerStore";
import { createDefaultMosaSettings, type MosaSettings } from "../tools/mosaSettings";
import {
  TowerModuleSettingsDialog,
  type TowerModuleSettingsDialogProps,
} from "../ui/editor/TowerModuleSettingsDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Root[] = [];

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
  return { holder, props };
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
      iconLibrary: { urlById: new Map([[900038, "/artifacts/icon-v1/900038.png"]]) },
    });
    const { holder } = mount({ initial: null });

    const dialog = holder.querySelector('[data-tower-module-settings="true"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(holder.querySelectorAll('[role="tab"]')).toHaveLength(4);
    expect(holder.querySelector('[data-mosa-tab="spending"]')?.getAttribute("aria-selected")).toBe("true");
    expect(holder.querySelector('[data-mosa-panel="spending"]')).not.toBeNull();
    expect(holder.querySelectorAll("[data-mosa-card-id]")).toHaveLength(39);
    expect(holder.querySelector('[data-mosa-card-id="0"]')?.textContent).toContain("随机卡牌");
    expect(holder.querySelector('[data-mosa-card-id="900038"]')?.textContent).toContain("吸血枪");
    expect(holder.querySelector('[data-mosa-card-id="900038"] img')?.getAttribute("src"))
      .toBe("/artifacts/icon-v1/900038.png");
    expect(holder.querySelector('[data-mosa-card-id="900038"] .mosa-card-icon.is-missing')).toBeNull();
    expect(holder.querySelector('[data-mosa-card-id="900037"] .mosa-card-icon.is-missing')).not.toBeNull();
    expect(holder.querySelector('[data-mosa-card-id="0"] .mosa-card-icon.is-random')).not.toBeNull();
    expect(holder.textContent).toContain("主副武器射击可以回血7%");
    expect(holder.textContent).not.toMatch(/\{\s*\d*\s*\}/);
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
    expect(initial.prices.filter((entry) => entry.cardId >= 900001)).toHaveLength(38);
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
      { roleId: 10, health: 1, attack: 1.2 },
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
    expect(numberInput(holder, "等级 2 每级提升生命上限").valueAsNumber).toBe(50);
    expect(numberInput(holder, "等级 2 每级提升伤害百分比").valueAsNumber).toBe(25);
    setNumber(numberInput(holder, "等级 2 每级提升伤害百分比"), 175);
    setNumber(numberInput(holder, "角色 10 血量成长权重"), 150);
    setNumber(numberInput(holder, "第 2 行角色 ID"), 10);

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
