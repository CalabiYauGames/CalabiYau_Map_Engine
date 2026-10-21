// 中文：推塔模块设置弹窗：卡牌商店、经济、经验与通用属性四个分页。
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ChartNoAxesCombined,
  CircleHelp,
  Coins,
  ImageOff,
  Plus,
  Settings2,
  ShoppingCart,
  Trash2,
  X,
} from "lucide-react";
import {
  formatMosaCardDescription,
  MOSA_ATTRIBUTES,
  MOSA_CARDS,
  MOSA_ROLES,
  type MosaAttributeMetadata,
  type MosaCardMetadata,
} from "../../tools/mosaMetadata";
import {
  cloneMosaSettings,
  createDefaultMosaSettings,
  MOSA_FLOAT32_MAX,
  MOSA_INT32_MAX,
  updateMosaAttribute,
  updateMosaCardPrice,
  type MosaSettings,
} from "../../tools/mosaSettings";
import { shortcutMatches, useShortcutStore } from "../../state/shortcutStore";
import { useViewerStore } from "../../state/viewerStore";
import { containModalTab } from "../modalFocus";
import { isPrimaryButton } from "../pointerGuards";
import { shouldOpenShortcutHelp } from "../shortcuts";
import { CommittedNumberInput } from "./CommittedNumberInput";
import { MosaRoleCombobox } from "./MosaRoleCombobox";

export interface TowerModuleSettingsDialogProps {
  open: boolean;
  /** Null means this map has no setting actor yet and should start from game defaults. */
  initial: MosaSettings | null;
  /** Receives one complete staged value. The caller owns persistence and history. */
  /** False keeps the draft open so the caller can report a persistence error. */
  onApply(settings: MosaSettings): boolean | void;
  onClose(): void;
}

type ModuleTab = "spending" | "income" | "experience" | "general";

const TABS = [
  { id: "spending", label: "消费设置", icon: ShoppingCart },
  { id: "income", label: "收入设置", icon: Coins },
  { id: "experience", label: "经验设置", icon: ChartNoAxesCombined },
  { id: "general", label: "通用设置", icon: Settings2 },
] as const;

const RANDOM_CARD = {
  cardId: 0,
  name: "随机卡牌",
  description: "随机获得一张卡牌",
  rarity: "random",
  defaultPrice: 0,
} as const;

type CardRow = MosaCardMetadata | typeof RANDOM_CARD;
type CardRarityFilter = "all" | CardRow["rarity"];
type CardStateFilter = "all" | "enabled" | "disabled";

const KNOWN_CARD_IDS = new Set<number>(MOSA_CARDS.map((card) => card.cardId));
const CARD_ROWS: readonly CardRow[] = [RANDOM_CARD, ...MOSA_CARDS];
const PERCENT_FLOAT32_MAX = MOSA_FLOAT32_MAX * 100;

function freshDraft(initial: MosaSettings | null): MosaSettings {
  return cloneMosaSettings(initial ?? createDefaultMosaSettings());
}

function snap(value: number, min: number, max: number, step: number): number {
  const increment = step > 0 ? step : 1;
  const rounded = Math.round(value / increment) * increment;
  return Math.min(Math.max(rounded, min), max);
}

function storedPercent(shown: number): number {
  return Math.min(shown / 100, MOSA_FLOAT32_MAX);
}

function shownPercent(stored: number): number {
  return stored * 100;
}

function duplicateRoleIds(settings: MosaSettings): ReadonlySet<number> {
  const counts = new Map<number, number>();
  settings.roleMultipliers.forEach((role) => counts.set(role.roleId, (counts.get(role.roleId) ?? 0) + 1));
  return new Set([...counts].filter(([, count]) => count > 1).map(([roleId]) => roleId));
}

function conflictingCardModes(settings: MosaSettings): boolean {
  return settings.prices.some((entry) => entry.cardId === RANDOM_CARD.cardId)
    && settings.prices.some((entry) => KNOWN_CARD_IDS.has(entry.cardId));
}

interface NumericInputProps {
  id?: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  recommendedMin?: number;
  recommendedMax?: number;
  suffix?: string;
  disabled?: boolean;
  invalid?: boolean;
  onChange(value: number): void;
}

function NumericInput(props: NumericInputProps) {
  return <span className="mosa-number-control">
    <CommittedNumberInput
      id={props.id}
      className="setting-number"
      label={props.label}
      invalid={props.invalid}
      min={props.min}
      max={props.max}
      step={props.step}
      value={props.value}
      disabled={props.disabled}
      onCommit={(value) => props.onChange(snap(value, props.min, props.max, props.step))}
    />
    {props.suffix ? <span className="mosa-number-suffix" aria-hidden="true">{props.suffix}</span> : null}
    {props.recommendedMin !== undefined && props.recommendedMax !== undefined
      ? <small className="mosa-recommended-range">
        推荐范围：{props.recommendedMin}–{props.recommendedMax}
      </small>
      : null}
  </span>;
}

function AttributePane(props: {
  type: 2 | 4;
  idPrefix: string;
  draft: MosaSettings;
  onChange(settings: MosaSettings): void;
}) {
  const attributes = MOSA_ATTRIBUTES.filter((attribute) => attribute.attrType === props.type);
  const shownValue = (attribute: MosaAttributeMetadata): number => {
    const stored = props.draft.attributes.find((entry) => entry.attributeId === attribute.id)?.value
      ?? attribute.default;
    const rate = attribute.conversionRate || 1;
    return stored / rate;
  };
  const setValue = (attribute: MosaAttributeMetadata, shown: number): void => {
    const stored = Math.min(shown * (attribute.conversionRate || 1), MOSA_FLOAT32_MAX);
    props.onChange(updateMosaAttribute(props.draft, attribute.id, stored));
  };

  return <div className="mosa-attribute-grid">
    {attributes.map((attribute) => {
      const id = `${props.idPrefix}-attribute-${attribute.id}`;
      return <div className="mosa-attribute-row" key={attribute.id} data-mosa-attribute-id={attribute.id}>
        <label htmlFor={id}>{attribute.label}</label>
        <NumericInput
          id={id}
          label={attribute.label}
          value={shownValue(attribute)}
          min={attribute.min}
          max={MOSA_FLOAT32_MAX / (attribute.conversionRate || 1)}
          step={attribute.step}
          recommendedMin={attribute.min}
          recommendedMax={attribute.max}
          suffix={attribute.conversionRate === 0.01 ? "%" : undefined}
          onChange={(value) => setValue(attribute, value)}
        />
      </div>;
    })}
  </div>;
}

function SpendingPane(props: { draft: MosaSettings; onChange(settings: MosaSettings): void }) {
  const iconLibrary = useViewerStore((state) => state.iconLibrary);
  const [query, setQuery] = useState("");
  const [rarityFilter, setRarityFilter] = useState<CardRarityFilter>("all");
  const [stateFilter, setStateFilter] = useState<CardStateFilter>("all");
  const [selectedCardIds, setSelectedCardIds] = useState<ReadonlySet<number>>(() => new Set());
  const [bulkPrice, setBulkPrice] = useState(0);
  const priceById = useMemo(
    () => new Map(props.draft.prices.map((entry) => [entry.cardId, entry.price])),
    [props.draft.prices],
  );
  const filteredCards = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return CARD_ROWS.filter((card) => {
      if (term && !card.name.toLocaleLowerCase().includes(term) && !String(card.cardId).includes(term)) return false;
      if (rarityFilter !== "all" && card.rarity !== rarityFilter) return false;
      const enabled = priceById.has(card.cardId);
      return stateFilter === "all" || (stateFilter === "enabled" ? enabled : !enabled);
    });
  }, [priceById, query, rarityFilter, stateFilter]);
  const selectedCards = CARD_ROWS.filter((card) => selectedCardIds.has(card.cardId));
  const selectedEnabledCount = selectedCards.filter((card) => priceById.has(card.cardId)).length;
  const randomAndRegularSelected = selectedCardIds.has(RANDOM_CARD.cardId)
    && selectedCards.some((card) => KNOWN_CARD_IDS.has(card.cardId));

  const setCardsEnabled = (cards: readonly CardRow[], enabled: boolean): void => {
    const ids = new Set(cards.map((card) => card.cardId));
    if (!enabled) {
      const next = cloneMosaSettings(props.draft);
      next.prices = next.prices.filter((entry) => !ids.has(entry.cardId));
      props.onChange(next);
      return;
    }

    const hasRandom = ids.has(RANDOM_CARD.cardId);
    const hasRegular = cards.some((card) => KNOWN_CARD_IDS.has(card.cardId));
    if (hasRandom && hasRegular) return;
    if (hasRandom) {
      const previousRandom = props.draft.prices.find((entry) => entry.cardId === RANDOM_CARD.cardId)?.price;
      const next = cloneMosaSettings(props.draft);
      next.prices = next.prices.filter((entry) => entry.cardId !== RANDOM_CARD.cardId
        && !KNOWN_CARD_IDS.has(entry.cardId));
      next.prices.push({ cardId: RANDOM_CARD.cardId, price: previousRandom ?? RANDOM_CARD.defaultPrice });
      props.onChange(next);
      return;
    }

    const withoutRandom = cloneMosaSettings(props.draft);
    withoutRandom.prices = withoutRandom.prices.filter((entry) => entry.cardId !== RANDOM_CARD.cardId);
    for (const card of cards) {
      if (!KNOWN_CARD_IDS.has(card.cardId) || withoutRandom.prices.some((entry) => entry.cardId === card.cardId)) continue;
      withoutRandom.prices.push({ cardId: card.cardId, price: card.defaultPrice });
    }
    props.onChange(withoutRandom);
  };

  const toggleSelection = (cardId: number, selected: boolean): void => {
    setSelectedCardIds((current) => {
      const next = new Set(current);
      if (selected) next.add(cardId);
      else next.delete(cardId);
      return next;
    });
  };
  const selectFilteredCards = (): void => {
    setSelectedCardIds((current) => new Set([...current, ...filteredCards.map((card) => card.cardId)]));
  };
  const applyBulkPrice = (): void => {
    const next = cloneMosaSettings(props.draft);
    next.prices = next.prices.map((entry) => (
      selectedCardIds.has(entry.cardId) ? { ...entry, price: bulkPrice } : entry
    ));
    props.onChange(next);
  };

  return <div className="mosa-spending-pane">
    <section className="mosa-card-toolbar" aria-label="卡牌筛选与批量操作">
      <div className="mosa-card-filters">
        <label className="mosa-card-search">
          <span>名称或卡牌 ID</span>
          <input
            type="search"
            aria-label="按名称或卡牌 ID 筛选"
            placeholder="输入名称或 ID"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        <label>
          <span>稀有度</span>
          <select aria-label="按稀有度筛选" value={rarityFilter}
            onChange={(event) => setRarityFilter(event.currentTarget.value as CardRarityFilter)}>
            <option value="all">全部</option>
            <option value="random">随机</option>
            <option value="blue">蓝色</option>
            <option value="purple">紫色</option>
            <option value="gold">金色</option>
          </select>
        </label>
        <label>
          <span>启用状态</span>
          <select aria-label="按启用状态筛选" value={stateFilter}
            onChange={(event) => setStateFilter(event.currentTarget.value as CardStateFilter)}>
            <option value="all">全部</option>
            <option value="enabled">已启用</option>
            <option value="disabled">未启用</option>
          </select>
        </label>
        <span className="mosa-card-filter-count" role="status">
          显示 {filteredCards.length} / {CARD_ROWS.length}，已选择 {selectedCardIds.size}
        </span>
      </div>
      <div className="mosa-card-bulk-actions">
        <button type="button" onClick={selectFilteredCards} disabled={filteredCards.length === 0}>全选当前筛选</button>
        <button type="button" onClick={() => setSelectedCardIds(new Set())} disabled={selectedCardIds.size === 0}>清空选择</button>
        <button type="button" onClick={() => setCardsEnabled(selectedCards, true)}
          disabled={selectedCardIds.size === 0 || randomAndRegularSelected}>批量启用</button>
        <button type="button" onClick={() => setCardsEnabled(selectedCards, false)} disabled={selectedCardIds.size === 0}>批量禁用</button>
        <NumericInput
          label="批量价格"
          value={bulkPrice}
          min={0}
          max={MOSA_INT32_MAX}
          step={10}
          recommendedMin={0}
          recommendedMax={9000}
          disabled={selectedEnabledCount === 0}
          onChange={setBulkPrice}
        />
        <button type="button" onClick={applyBulkPrice} disabled={selectedEnabledCount === 0}>应用批量价格</button>
      </div>
      <p className="mosa-bulk-hint">批量价格仅修改已启用的选择项；未启用卡牌请先批量启用。</p>
      {randomAndRegularSelected
        ? <p className="mosa-toolbar-warning" role="alert">随机卡牌与普通卡牌不可同时批量启用，请调整选择。</p>
        : null}
    </section>
    <div className="mosa-card-grid">
    {filteredCards.map((card) => {
      const storedPrice = priceById.get(card.cardId);
      const price = storedPrice === undefined ? undefined : { price: storedPrice };
      const enabled = price !== undefined;
      const selected = selectedCardIds.has(card.cardId);
      const rarity = card.rarity === "random"
        ? "随机"
        : card.rarity === "blue" ? "蓝色" : card.rarity === "purple" ? "紫色" : "金色";
      const iconUrl = iconLibrary?.urlById.get(card.cardId);
      return <article
        key={card.cardId}
        className={`mosa-card-row mosa-card-row--${card.rarity}${enabled ? " is-enabled" : ""}${selected ? " is-bulk-selected" : ""}`}
        data-mosa-card-id={card.cardId}
      >
        <span className={`mosa-card-icon${iconUrl ? "" : card.cardId === RANDOM_CARD.cardId ? " is-random" : " is-missing"}`} aria-hidden="true">
          {iconUrl
            ? <img src={iconUrl} alt="" loading="lazy" decoding="async" draggable={false} />
            : card.cardId === RANDOM_CARD.cardId ? <CircleHelp size={30} /> : <ImageOff size={24} />}
        </span>
        <label className="mosa-card-toggle">
          <input
            className="setting-checkbox"
            type="checkbox"
            checked={enabled}
            aria-label={`启用${card.name}`}
            onChange={(event) => setCardsEnabled([card], event.currentTarget.checked)}
          />
          <span>{card.name}</span>
        </label>
        <label className="mosa-card-select">
          <input className="setting-checkbox" type="checkbox" checked={selected}
            aria-label={`选择${card.name}用于批量操作`}
            onChange={(event) => toggleSelection(card.cardId, event.currentTarget.checked)} />
          <span>批量</span>
        </label>
        <span className={`mosa-rarity mosa-rarity--${card.rarity}`}>{rarity}</span>
        <p>{"descriptionParams" in card ? formatMosaCardDescription(card) : card.description}</p>
        <span className="mosa-card-id">ID {card.cardId}</span>
        <NumericInput
          label={`${card.name}价格`}
          value={price?.price ?? card.defaultPrice}
          min={0}
          max={MOSA_INT32_MAX}
          step={10}
          recommendedMin={0}
          recommendedMax={9000}
          suffix="经济"
          disabled={!enabled}
          onChange={(value) => props.onChange(updateMosaCardPrice(props.draft, card.cardId, value))}
        />
      </article>;
    })}
    {filteredCards.length === 0 ? <p className="mosa-card-filter-empty">没有符合筛选条件的卡牌</p> : null}
    </div>
  </div>;
}

function ExperiencePane(props: { draft: MosaSettings; onChange(settings: MosaSettings): void }) {
  const duplicates = duplicateRoleIds(props.draft);
  const editLevel = (index: number, patch: Partial<MosaSettings["levels"][number]>): void => {
    const next = cloneMosaSettings(props.draft);
    next.levels[index] = { ...next.levels[index], ...patch };
    props.onChange(next);
  };
  const editRole = (index: number, patch: Partial<MosaSettings["roleMultipliers"][number]>): void => {
    const next = cloneMosaSettings(props.draft);
    next.roleMultipliers[index] = { ...next.roleMultipliers[index], ...patch };
    props.onChange(next);
  };
  const removeLevel = (index: number): void => {
    const next = cloneMosaSettings(props.draft);
    next.levels.splice(index, 1);
    props.onChange(next);
  };
  const removeRole = (index: number): void => {
    const next = cloneMosaSettings(props.draft);
    next.roleMultipliers.splice(index, 1);
    props.onChange(next);
  };
  const addLevel = (): void => {
    if (props.draft.levels.length >= 30) return;
    const next = cloneMosaSettings(props.draft);
    next.levels.push({ expRequired: 10, bonusMaxHealth: 0, bonusAttack: 0 });
    props.onChange(next);
  };
  const addRole = (): void => {
    const used = new Set(props.draft.roleMultipliers.map((role) => role.roleId));
    let roleId = MOSA_ROLES.find((role) => !used.has(role.roleId))?.roleId ?? 1;
    while (used.has(roleId) && roleId < MOSA_INT32_MAX) roleId += 1;
    if (used.has(roleId)) return;
    const next = cloneMosaSettings(props.draft);
    next.roleMultipliers.push({ roleId, health: 1, attack: 1 });
    props.onChange(next);
  };

  return <div className="mosa-experience">
    <section className="mosa-experience-section" aria-labelledby="mosa-level-heading">
      <div className="mosa-section-heading">
        <div>
          <h3 id="mosa-level-heading">等级成长</h3>
          <span>{props.draft.levels.length} / 30</span>
        </div>
        <button className="table-command" type="button" disabled={props.draft.levels.length >= 30} onClick={addLevel}>
          <Plus size={14} />新增等级
        </button>
      </div>
      <div className="mosa-table mosa-level-table">
        <div className="mosa-table-head" aria-hidden="true">
          <span>等级</span><span>所需经验</span><span>每级提升生命上限</span><span>每级提升伤害百分比</span><span />
        </div>
        {props.draft.levels.length === 0 ? <p className="mosa-empty-row">暂无等级数据</p> : null}
        {props.draft.levels.map((level, index) => {
          const levelNumber = index + 2;
          return <div className="mosa-table-row" key={index} data-mosa-level-index={index}>
            <strong>Lv.{levelNumber}</strong>
            <NumericInput label={`等级 ${levelNumber} 所需经验`} value={level.expRequired} min={10} max={MOSA_INT32_MAX} step={10}
              recommendedMin={10} recommendedMax={3000}
              onChange={(expRequired) => editLevel(index, { expRequired })} />
            <NumericInput label={`等级 ${levelNumber} 每级提升生命上限`} value={level.bonusMaxHealth} min={0} max={MOSA_FLOAT32_MAX} step={10}
              recommendedMin={0} recommendedMax={1000}
              onChange={(bonusMaxHealth) => editLevel(index, { bonusMaxHealth })} />
            <NumericInput label={`等级 ${levelNumber} 每级提升伤害百分比`} value={shownPercent(level.bonusAttack)} min={0} max={PERCENT_FLOAT32_MAX} step={1}
              recommendedMin={0} recommendedMax={200} suffix="%"
              onChange={(value) => editLevel(index, { bonusAttack: storedPercent(value) })} />
            <button className="mosa-remove-button" type="button" title={`删除等级 ${levelNumber}`} aria-label={`删除等级 ${levelNumber}`} onClick={() => removeLevel(index)}>
              <Trash2 size={14} />
            </button>
          </div>;
        })}
      </div>
    </section>

    <section className="mosa-experience-section" aria-labelledby="mosa-role-heading">
      <div className="mosa-section-heading">
        <div>
          <h3 id="mosa-role-heading">角色成长权重</h3>
          <span>{props.draft.roleMultipliers.length}</span>
        </div>
        <button className="table-command" type="button" onClick={addRole}><Plus size={14} />新增角色</button>
      </div>
      {duplicates.size > 0 ? <p className="mosa-validation-error" role="alert">角色 ID 不可重复</p> : null}
      <div className="mosa-table mosa-role-table">
        <div className="mosa-table-head" aria-hidden="true">
          <span>角色 ID 与名称</span><span>血量成长权重</span><span>伤害成长权重</span><span />
        </div>
        {props.draft.roleMultipliers.length === 0 ? <p className="mosa-empty-row">暂无角色成长权重</p> : null}
        {props.draft.roleMultipliers.map((role, index) => <div className="mosa-table-row" key={index} data-mosa-role-index={index}>
          <div className="mosa-role-identity">
            <MosaRoleCombobox
              label={`第 ${index + 1} 行角色 ID`}
              value={role.roleId}
              invalid={duplicates.has(role.roleId)}
              excludedRoleIds={new Set(props.draft.roleMultipliers
                .filter((_, otherIndex) => otherIndex !== index)
                .map((entry) => entry.roleId))}
              onChange={(roleId) => editRole(index, { roleId })}
            />
          </div>
          <NumericInput label={`角色 ${role.roleId} 血量成长权重`} value={shownPercent(role.health)} min={0} max={PERCENT_FLOAT32_MAX} step={1}
            recommendedMin={0} recommendedMax={200} suffix="%"
            onChange={(value) => editRole(index, { health: storedPercent(value) })} />
          <NumericInput label={`角色 ${role.roleId} 伤害成长权重`} value={shownPercent(role.attack)} min={0} max={PERCENT_FLOAT32_MAX} step={1}
            recommendedMin={0} recommendedMax={200} suffix="%"
            onChange={(value) => editRole(index, { attack: storedPercent(value) })} />
          <button className="mosa-remove-button" type="button" title={`删除角色 ${role.roleId}`} aria-label={`删除角色 ${role.roleId}`} onClick={() => removeRole(index)}>
            <Trash2 size={14} />
          </button>
        </div>)}
      </div>
    </section>
  </div>;
}

/** The push-tower mode's V panel, staged until a single explicit apply. */
export function TowerModuleSettingsDialog(props: TowerModuleSettingsDialogProps) {
  const idPrefix = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [activeTab, setActiveTab] = useState<ModuleTab>("spending");
  const [draft, setDraft] = useState<MosaSettings>(() => freshDraft(props.initial));
  const duplicates = duplicateRoleIds(draft);
  const cardModesConflict = conflictingCardModes(draft);

  useEffect(() => {
    if (!props.open) return;
    setDraft(freshDraft(props.initial));
    setActiveTab("spending");
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      const previous = returnFocusRef.current;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      returnFocusRef.current = null;
    };
    // Opening starts a session. Later parent renders must not replace its staged values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // 中文：打开时重建草稿；之后父组件重渲染不会覆盖正在编辑的值。
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (document.querySelector('[data-shortcut-help="true"]')) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        const target = event.target;
        // 中文：输入法组合或组合框展开时，Escape 交给控件自己处理。
        if (target instanceof HTMLElement && target.dataset.mosaRoleComposing === "true") return;
        if (target instanceof HTMLElement
          && target.getAttribute("role") === "combobox"
          && target.getAttribute("aria-expanded") === "true") return;
        event.preventDefault();
        event.stopImmediatePropagation();
        props.onClose();
        return;
      }
      if (shouldOpenShortcutHelp(event, useShortcutStore.getState().bindings)) return;
      if (containModalTab(event, dialogRef.current)) return;
      if (event.target instanceof Node && dialogRef.current?.contains(event.target)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      dialogRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [props.onClose, props.open]);

  if (!props.open) return null;

  const activateAdjacentTab = (event: React.KeyboardEvent, index: number): void => {
    // 中文：分页支持左右方向键、Home 与 End 切换。
    let target = index;
    if (event.key === "ArrowRight") target = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") target = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") target = 0;
    else if (event.key === "End") target = TABS.length - 1;
    else return;
    event.preventDefault();
    setActiveTab(TABS[target].id);
    tabRefs.current[target]?.focus();
  };

  return <div
    className="modal-backdrop tower-module-settings-backdrop"
    role="presentation"
    onMouseDown={(event) => { if (isPrimaryButton(event)) props.onClose(); }}
  >
    <section
      className="tower-module-settings-dialog"
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${idPrefix}-title`}
      data-tower-module-settings="true"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (!shortcutMatches(event.nativeEvent, "help", useShortcutStore.getState().bindings)) {
          event.stopPropagation();
        }
      }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <header className="dialog-header mosa-dialog-header">
        <div className="mosa-dialog-title">
          <Settings2 size={18} aria-hidden="true" />
          <h2 id={`${idPrefix}-title`}>模块设置</h2>
        </div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={props.onClose}><X size={18} /></button>
      </header>

      <div className="mosa-tabs" role="tablist" aria-label="模块设置分类">
        {TABS.map((tab, index) => {
          const Icon = tab.icon;
          return <button
            key={tab.id}
            ref={(element) => { tabRefs.current[index] = element; }}
            id={`${idPrefix}-tab-${tab.id}`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`${idPrefix}-panel-${tab.id}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            data-mosa-tab={tab.id}
            onClick={() => setActiveTab(tab.id)}
            onKeyDown={(event) => activateAdjacentTab(event, index)}
          ><Icon size={15} aria-hidden="true" /><span>{tab.label}</span></button>;
        })}
      </div>

      <div className="mosa-dialog-body">
        <div
          id={`${idPrefix}-panel-${activeTab}`}
          role="tabpanel"
          aria-labelledby={`${idPrefix}-tab-${activeTab}`}
          data-mosa-panel={activeTab}
        >
          {activeTab === "spending" ? <SpendingPane draft={draft} onChange={setDraft} /> : null}
          {activeTab === "income" ? <AttributePane type={2} idPrefix={idPrefix} draft={draft} onChange={setDraft} /> : null}
          {activeTab === "experience" ? <ExperiencePane draft={draft} onChange={setDraft} /> : null}
          {activeTab === "general" ? <AttributePane type={4} idPrefix={idPrefix} draft={draft} onChange={setDraft} /> : null}
        </div>
      </div>

      {cardModesConflict ? <p className="mosa-validation-error mosa-dialog-validation" role="alert">
        随机卡牌与指定卡牌不可同时启用，请在消费设置中选择一种。
      </p> : null}

      <footer className="dialog-footer">
        <button className="secondary-command" type="button" onClick={props.onClose}>取消</button>
        <button
          className="primary-command"
          type="button"
          disabled={duplicates.size > 0 || cardModesConflict}
          onClick={() => {
            if (props.onApply(cloneMosaSettings(draft)) !== false) props.onClose();
          }}
        >应用</button>
      </footer>
    </section>
  </div>;
}
