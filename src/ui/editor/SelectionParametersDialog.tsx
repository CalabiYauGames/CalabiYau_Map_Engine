// 中文：选中模块参数弹窗：编辑自定义属性，先存本地草稿，确认后再应用。
import { useEffect, useRef, useState } from "react";
import { Minus, Plus, SlidersHorizontal, X } from "lucide-react";
import type { ItemAttribute, ItemCatalogEntry } from "../../api/contracts";
import type { EditorActor } from "../../editor/actors";
import { useShortcutStore } from "../../state/shortcutStore";
import {
  calculateMinionCombatValues,
  modeCombatCurveFor,
  type MinionScaledValues,
} from "../../tools/minionCombatValues";
import { gameModeLabel } from "../../tools/mapSettings";
import { isPrimaryButton } from "../pointerGuards";
import { shouldOpenShortcutHelp } from "../shortcuts";
import { containModalTab } from "../modalFocus";
import { ParameterSection, shownOf } from "./ParameterSection";
import { CommittedNumberInput } from "./CommittedNumberInput";

type MinionParameterName =
  | "TurretTargetCamp"
  | "RefreshInterval"
  | "InitialDelay"
  | "EachMinionNum"
  | "MaxTurn"
  | "InitialAttack"
  | "InitialHealth"
  | "EachMinionAttack"
  | "EachMinionHealth"
  | "InitialSpeed"
  | "RefreshType"
  | "BeKillGold"
  | "EachMinionGold"
  | "BeKillExp"
  | "EachMinionExp"
  | "MinionScale"
  | "SearchRevengeRange";

interface ResolvedMinionParameter {
  attribute: ItemAttribute;
  slot: number;
  stored: number;
  shown: number;
}

function formattedStat(value: number): string {
  const rounded = Number(value.toFixed(6));
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function formattedSpeed(value: number): string {
  return `${formattedStat(value)} cm/s (${formattedStat(value / 100)} m/s)`;
}

function formattedPercent(value: number): string {
  return `${formattedStat(value * 100)}%`;
}

function optionLabel(parameter: ResolvedMinionParameter): string {
  return parameter.attribute.options.find((option) => option.value === parameter.shown)?.label
    ?? formattedStat(parameter.shown);
}

function paramsDiffer(
  item: NonNullable<SelectionParametersDialogProps["item"]>,
  actors: readonly EditorActor[],
): boolean {
  if (actors.length < 2) return false;
  const storedAt = (actor: EditorActor, slot: number): number => (
    actor.params[slot] ?? item.customDefaults[slot] ?? 0
  );
  return actors.slice(1).some((actor) => item.customProperty.some((_, slot) => (
    storedAt(actor, slot) !== storedAt(actors[0], slot)
  )));
}

function formattedAttack(values: MinionScaledValues): string {
  const segments = values.normalAttackSegments;
  if (segments.length === 0) return "-";
  const first = formattedStat(segments[0]);
  return segments.every((value) => value === segments[0]) && segments.length > 1
    ? `${first} x ${segments.length} 段`
    : segments.map(formattedStat).join(" + ");
}

function candidateValues<T>(
  values: readonly [T, T],
  select: (value: T) => string,
): string {
  const [withoutFirstWave, withFirstWave] = values.map(select);
  return withoutFirstWave === withFirstWave
    ? withoutFirstWave
    : `${withoutFirstWave} / ${withFirstWave}`;
}

interface MinionStatRowProps {
  stat: string;
  label: string;
  detail: string;
  value: string;
  slot?: number;
}

function MinionStatRow(props: MinionStatRowProps) {
  return <div data-minion-stat={props.stat}>
    <dt>{props.label}<small>{props.detail}</small></dt>
    <dd>{props.slot === undefined
      ? <span className="minion-stat-static">{props.value}</span>
      : <output htmlFor={`param-${props.slot}`} aria-label={`${props.label}当前数值`}>{props.value}</output>}
    </dd>
  </div>;
}

function MinionCalculatedValues(
  props: Pick<SelectionParametersDialogProps, "item" | "actors" | "gameMode" | "attributeFor" | "draft">,
) {
  const [wave, setWave] = useState(1);
  const [curveKey, setCurveKey] = useState(0);
  const curve = modeCombatCurveFor(props.gameMode);
  const curveSignature = curve?.points.map((point) => point.curveKey).join(",") ?? "";

  useEffect(() => {
    setCurveKey(curve?.points[0]?.curveKey ?? 0);
  }, [props.gameMode, props.item?.id, curveSignature]);

  if (!props.item) return null;
  const itemId = props.item.id;
  const parameters = new Map<string, ResolvedMinionParameter>();
  props.item.customProperty.forEach((id, slot) => {
    const attribute = props.attributeFor(id);
    if (!attribute) return;
    const stored = props.draft[slot] ?? props.item?.customDefaults[slot] ?? attribute.default;
    parameters.set(attribute.name, {
      attribute,
      slot,
      stored,
      shown: shownOf(attribute, stored, itemId),
    });
  });
  const parameter = (name: MinionParameterName): ResolvedMinionParameter | null => (
    parameters.get(name) ?? null
  );
  const initialAttack = parameter("InitialAttack");
  const initialHealth = parameter("InitialHealth");
  const initialSpeed = parameter("InitialSpeed");
  const eachAttack = parameter("EachMinionAttack");
  const eachHealth = parameter("EachMinionHealth");
  if (!initialAttack || !initialHealth || !initialSpeed || !eachAttack || !eachHealth) return null;

  const maxTurn = parameter("MaxTurn");
  const maxPreviewWave = Math.max(1, maxTurn && maxTurn.shown > 0 ? maxTurn.shown : maxTurn?.attribute.max ?? 50);
  const shownWave = Math.min(wave, maxPreviewWave);
  const selectedCurveKey = curve?.points.some((point) => point.curveKey === curveKey)
    ? curveKey
    : curve?.points[0]?.curveKey;
  const baseGold = parameter("BeKillGold");
  const eachGold = parameter("EachMinionGold");
  const baseExperience = parameter("BeKillExp");
  const eachExperience = parameter("EachMinionExp");
  const values = calculateMinionCombatValues({
    itemId: props.item.id,
    gameMode: props.gameMode,
    initial: {
      attack: initialAttack.stored,
      health: initialHealth.stored,
      speed: initialSpeed.stored,
    },
    perWave: { attack: eachAttack.stored, health: eachHealth.stored },
    wave: shownWave,
    modeCurveKey: selectedCurveKey,
    economy: baseGold && eachGold && baseExperience && eachExperience ? {
      baseGold: baseGold.stored,
      baseExperience: baseExperience.stored,
      goldPerWaveStoredMultiplier: eachGold.stored,
      experiencePerWaveStoredMultiplier: eachExperience.stored,
    } : undefined,
  });
  if (!values || !values.conditionalWave) return null;

  const camp = parameter("TurretTargetCamp");
  const refreshInterval = parameter("RefreshInterval");
  const initialDelay = parameter("InitialDelay");
  const minionsPerWave = parameter("EachMinionNum");
  const refreshType = parameter("RefreshType");
  const scale = parameter("MinionScale");
  const searchRange = parameter("SearchRevengeRange");
  const [firstWaveBase, firstWaveIncluded] = values.conditionalWave.candidates;
  const waveCandidates: [MinionScaledValues, MinionScaledValues] = [firstWaveBase, firstWaveIncluded];
  const modeConfiguration = values.modeConfiguration;
  const distinctModePoints = modeConfiguration
    ? new Set(modeConfiguration.curve.points.map((point) => (
        `${point.health}/${point.armor}/${point.damageFactor}/${point.speedFactor}`
      ))).size > 1
    : false;
  const combatSource = modeConfiguration
    ? `模式配置 · 曲线键 ${modeConfiguration.selectedPoint.curveKey}`
    : "角色模板回退 · 当前模式无配置";
  const interval = `${values.template.attackIntervalApproximate ? "约 " : ""}${formattedStat(values.template.attackIntervalSeconds)} 秒`;

  return <section className="inspector-section minion-calculated-values" data-minion-calculated-values="true">
      <div className="minion-section-heading">
        <div>
          <h3>当前战斗数值 · {values.template.kindLabel}</h3>
          <small>{gameModeLabel(props.gameMode)} · 出生点配置推算</small>
        </div>
        <span>Role {values.template.roleId}</span>
      </div>
      {paramsDiffer(props.item, props.actors) ? <p className="minion-calculation-note is-warning">
        所选物件的原参数不一致；当前预览以首个物件为基准，应用后会统一为面板中的值。
      </p> : null}
      <div className="minion-calculation-context">
        <div className="minion-value-source"><span>战斗基值来源</span><strong>{combatSource}</strong></div>
        <div><span>归属阵营</span><strong>{camp ? optionLabel(camp) : "-"}</strong></div>
        <div><span>每波数量</span><strong>{minionsPerWave ? formattedStat(minionsPerWave.shown) : "-"}</strong></div>
        <div><span>首波延迟</span><strong>{initialDelay ? `${formattedStat(initialDelay.shown)} 秒` : "-"}</strong></div>
        <div><span>刷新间隔</span><strong>{refreshInterval ? `${formattedStat(refreshInterval.shown)} 秒` : "-"}</strong></div>
        <div><span>刷新规则</span><strong>{refreshType ? optionLabel(refreshType) : "-"}</strong></div>
        <div className="minion-wave-control">
          <span>预览波次</span>
          <div>
            <button
              className="secondary-command"
              type="button"
              title="上一波"
              aria-label="上一波"
              disabled={shownWave <= 1}
              onClick={() => setWave(Math.max(1, shownWave - 1))}
            ><Minus size={13} /></button>
            <CommittedNumberInput
              className="setting-number"
              label="预览波次"
              min={1}
              max={maxPreviewWave}
              step={1}
              value={shownWave}
              onCommit={(next) => setWave(Math.min(maxPreviewWave, Math.max(1, Math.round(next))))}
            />
            <button
              className="secondary-command"
              type="button"
              title="下一波"
              aria-label="下一波"
              disabled={shownWave >= maxPreviewWave}
              onClick={() => setWave(Math.min(maxPreviewWave, shownWave + 1))}
            ><Plus size={13} /></button>
          </div>
        </div>
        {modeConfiguration && distinctModePoints ? <label className="minion-curve-select">
          <span>曲线键</span>
          <select
            className="setting-select"
            value={modeConfiguration.selectedPoint.curveKey}
            onChange={(event) => setCurveKey(Number(event.currentTarget.value))}
          >
            {modeConfiguration.curve.points.map((point) => <option key={point.curveKey} value={point.curveKey}>
              键 {point.curveKey} · 生命 {formattedStat(point.health)} / 护甲 {formattedStat(point.armor)}
            </option>)}
          </select>
        </label> : null}
      </div>

      <div className="minion-stat-group" data-minion-stat-group="survival">
        <h4>生存</h4>
        <dl>
          <MinionStatRow
            stat="health"
            label="生命"
            detail={`基值 ${formattedStat(values.initial.baseHealth)} × 初始生命 ${formattedStat(initialHealth.stored)}`}
            value={formattedStat(values.initial.health)}
            slot={initialHealth.slot}
          />
          <MinionStatRow
            stat="armor"
            label="护甲"
            detail={`基值 ${formattedStat(values.initial.armor)}；不受出生点生命倍率影响`}
            value={formattedStat(values.initial.armor)}
          />
        </dl>
      </div>
      <div className="minion-stat-group" data-minion-stat-group="attack">
        <h4>攻击</h4>
        <dl>
          <MinionStatRow
            stat="normal-attack"
            label="普通攻击"
            detail={`每段模板 ${formattedStat(values.template.normalAttackSegments[0])} × 伤害倍率 ${formattedStat(values.initial.damageFactor)}x × 初始攻击 ${formattedStat(initialAttack.stored)}`}
            value={formattedAttack(values.initial)}
            slot={initialAttack.slot}
          />
          {values.initial.effectiveHeavyAttack === null ? null : <MinionStatRow
            stat="heavy-attack"
            label="特殊重击"
            detail={`武器模板 ${formattedStat(values.template.heavyAttack ?? 0)} × 伤害倍率 ${formattedStat(values.initial.damageFactor)}x；不受出生点攻击倍率影响`}
            value={formattedStat(values.initial.effectiveHeavyAttack)}
          />}
          <MinionStatRow stat="attack-interval" label="AI 配置攻击间隔" detail="配置节奏，不等同于动画后的实测攻击周期" value={interval} />
        </dl>
      </div>
      <div className="minion-stat-group" data-minion-stat-group="movement">
        <h4>移动与感知</h4>
        <dl>
          <MinionStatRow
            stat="standing-speed"
            label="站立速度"
            detail={`模板 ${formattedStat(values.template.movementCmPerSecond.standing)} cm/s × 移速倍率 ${formattedStat(values.initial.speedFactor)}x × 初始移速 ${formattedStat(initialSpeed.stored)}`}
            value={formattedSpeed(values.initial.movementCmPerSecond.standing)}
            slot={initialSpeed.slot}
          />
          <MinionStatRow
            stat="running-speed"
            label="奔跑速度"
            detail={`模板 ${formattedStat(values.template.movementCmPerSecond.running)} cm/s × 移速倍率 ${formattedStat(values.initial.speedFactor)}x × 初始移速 ${formattedStat(initialSpeed.stored)}`}
            value={formattedSpeed(values.initial.movementCmPerSecond.running)}
            slot={initialSpeed.slot}
          />
          <MinionStatRow
            stat="sprint-speed"
            label="冲刺速度"
            detail={`模板 ${formattedStat(values.template.movementCmPerSecond.sprinting)} cm/s × 移速倍率 ${formattedStat(values.initial.speedFactor)}x × 初始移速 ${formattedStat(initialSpeed.stored)}`}
            value={formattedSpeed(values.initial.movementCmPerSecond.sprinting)}
            slot={initialSpeed.slot}
          />
          <MinionStatRow
            stat="scale"
            label="体型"
            detail="参数直接存储为模型缩放倍率"
            value={scale ? `${formattedPercent(scale.stored)} (${formattedStat(scale.stored)}x)` : "-"}
            slot={scale?.slot}
          />
          <MinionStatRow
            stat="search-range"
            label="索敌 / 复仇范围"
            detail="面板单位 m；地图记录单位 cm"
            value={searchRange ? `${formattedStat(searchRange.shown)} m (${formattedStat(searchRange.stored)} cm)` : "-"}
            slot={searchRange?.slot}
          />
        </dl>
      </div>
      <div className="minion-stat-group minion-wave-values" data-minion-stat-group="wave">
        <h4>第 {shownWave} 波条件预览</h4>
        <p className="minion-calculation-note">
          按当前模式配置或模板回退基值推算。左值首波不增长，右值首波计入一次增长；相同时只显示一个值。
        </p>
        <dl>
          <MinionStatRow
            stat="wave-health"
            label="生命"
            detail={`基值 ${formattedStat(values.initial.baseHealth)} × (初始 ${formattedStat(initialHealth.stored)} + 每波 ${formattedPercent(eachHealth.stored)} × ${firstWaveBase.appliedWaveIncrements} / ${firstWaveIncluded.appliedWaveIncrements} 次)`}
            value={candidateValues(waveCandidates, (candidate) => formattedStat(candidate.health))}
          />
          <MinionStatRow
            stat="wave-normal-attack"
            label="普通攻击"
            detail={`每段模板 ${formattedStat(values.template.normalAttackSegments[0])} × 伤害倍率 ${formattedStat(values.initial.damageFactor)}x × (初始 ${formattedStat(initialAttack.stored)} + 每波 ${formattedPercent(eachAttack.stored)} × ${firstWaveBase.appliedWaveIncrements} / ${firstWaveIncluded.appliedWaveIncrements} 次)`}
            value={candidateValues(waveCandidates, formattedAttack)}
          />
        </dl>
      </div>
      {values.economy?.conditionalWave ? <div className="minion-stat-group minion-economy-values" data-minion-stat-group="economy">
        <h4>推塔射击奖励条件预览 · 第 {shownWave} 波</h4>
        <p className="minion-calculation-note">按“基础奖励 × (1 + 每波系数 × 次数)”推算，左右首波口径同上。</p>
        <dl>
          <MinionStatRow
            stat="wave-gold"
            label="击杀经济"
            detail={`基础 ${formattedStat(values.economy.baseGold)} · 每波 +${formattedPercent(values.economy.goldPerWaveStoredMultiplier)}`}
            value={candidateValues(values.economy.conditionalWave.candidates, (candidate) => formattedStat(candidate.killGold))}
          />
          <MinionStatRow
            stat="wave-experience"
            label="击杀经验"
            detail={`基础 ${formattedStat(values.economy.baseExperience)} · 每波 +${formattedPercent(values.economy.experiencePerWaveStoredMultiplier)}`}
            value={candidateValues(values.economy.conditionalWave.candidates, (candidate) => formattedStat(candidate.killExperience))}
          />
        </dl>
      </div> : null}
    </section>;
}

export interface SelectionParametersDialogProps {
  open: boolean;
  /** The item resolved when G was pressed. It stays fixed until this dialog closes. */
  item: Pick<ItemCatalogEntry, "id" | "name" | "customProperty" | "customDefaults"> | null;
  /** The actors selected when G was pressed, not the live viewport selection. */
  actors: readonly EditorActor[];
  /** The effective map mode captured with the selection. */
  gameMode: number;
  attributeFor(id: number): ItemAttribute | null;
  /** A parent-owned draft so closing can discard it without touching the model. */
  draft: readonly number[];
  onDraftChange(values: number[]): void;
  /** Called once with the frozen actor IDs and the complete parameter array. */
  onApply(actorIds: number[], values: number[]): void;
  onClose(): void;
}

/** The game's per-item G panel, staged locally until the user applies it. */
export function SelectionParametersDialog(props: SelectionParametersDialogProps) {
  const dialogRef = useRef<HTMLElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const visible = props.open
    && props.item !== null
    && props.actors.length > 0
    && props.item.customProperty.length > 0;

  useEffect(() => {
    if (!visible) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      const previous = returnFocusRef.current;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      returnFocusRef.current = null;
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      // F1 opens a higher modal. While it is present, its focus trap owns every
      // key (including Escape and shortcut rebinding) until it closes.
      // 中文：快捷键帮助层打开时，由它的焦点陷阱优先处理所有按键。
      if (document.querySelector('[data-shortcut-help="true"]')) return;
      if (event.key === "Escape") {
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
  }, [props.onClose, visible]);

  if (!visible || !props.item) return null;
  const actorIds = props.actors.map((actor) => actor.id);
  return <div
    className="modal-backdrop selection-parameters-backdrop"
    role="presentation"
    onMouseDown={(event) => { if (isPrimaryButton(event)) props.onClose(); }}
  >
    <section
      className="selection-parameters-dialog"
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby="selection-parameters-title"
      data-selection-parameters="true"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (!shouldOpenShortcutHelp(event.nativeEvent, useShortcutStore.getState().bindings)) {
          event.stopPropagation();
        }
      }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <header className="dialog-header">
        <div className="selection-parameters-title">
          <SlidersHorizontal size={18} aria-hidden="true" />
          <div>
            <h2 id="selection-parameters-title">属性设置</h2>
            <span>{props.item.name || `ItemID ${props.item.id}`} · {props.actors.length} 个物件</span>
          </div>
        </div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" onClick={props.onClose}><X size={18} /></button>
      </header>
      <div className="selection-parameters-body">
        <MinionCalculatedValues
          item={props.item}
          actors={props.actors}
          gameMode={props.gameMode}
          attributeFor={props.attributeFor}
          draft={props.draft}
        />
        <ParameterSection
          itemId={props.item.id}
          customProperty={props.item.customProperty}
          attributeFor={props.attributeFor}
          values={props.draft}
          actorCount={props.actors.length}
          onChange={props.onDraftChange}
        />
      </div>
      <footer className="dialog-footer">
        <button className="secondary-command" type="button" onClick={props.onClose}>取消</button>
        <button
          className="primary-command"
          type="button"
          onClick={() => {
            props.onApply(actorIds, [...props.draft]);
            props.onClose();
          }}
        >应用</button>
      </footer>
    </section>
  </div>;
}
