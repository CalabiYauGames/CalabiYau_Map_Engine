// 中文：地图优化弹窗：方块重叠去重与模型内部抽空，支持选区/全图范围。
import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Box,
  Boxes,
  Layers3,
  ListFilter,
  Loader2,
  Map as MapIcon,
  MousePointer2,
  ScanSearch,
  Trash2,
  X,
} from "lucide-react";
import type { ItemCatalogEntry } from "../../api/contracts";
import type { AssetLookup } from "../../api/loadAssetMap";
import type { IconLibrary } from "../../api/loadIconLibrary";
import { actorCell, MOSA_SETTINGS_ITEM_ID, type EditorActor, type EditorTransform } from "../../editor/actors";
import { boxContains, type CellBox } from "../../editor/cells";
import { shortcutMatches, useShortcutStore } from "../../state/shortcutStore";
import {
  findModelOptimizationRemovalIds,
  findOverlapGroups,
  findOverlapRemovalIds,
  isModelOptimizationActor,
  type OverlapGroup,
} from "../../tools/mapOptimization";
import { CONTEXT_HELP_OPEN_SELECTOR, ContextHelp } from "../ContextHelp";
import { ItemSelectionList } from "../items/ItemSelectionList";
import { containModalTab } from "../modalFocus";
import { isPrimaryButton } from "../pointerGuards";
import { shouldOpenShortcutHelp } from "../shortcuts";

export type MapOptimizationKind = "deduplicate" | "model";
type OptimizationScope = "selection" | "all";
type ItemFilterMode = "only" | "exclude";
type ModelOptimizationMode = "hollow" | "shell";

type OptimizationScanResult =
  | {
    readonly kind: "deduplicate";
    readonly actors: readonly EditorActor[];
    readonly filterMode: ItemFilterMode;
    readonly itemIds: readonly number[];
    readonly groups: OverlapGroup[];
  }
  | {
    readonly kind: "model";
    readonly actors: readonly EditorActor[];
    readonly mode: ModelOptimizationMode;
    readonly removalIds: number[];
    readonly processableCount: number;
  };

const EMPTY_OVERLAP_GROUPS: readonly OverlapGroup[] = [];
const EMPTY_REMOVAL_IDS: readonly number[] = [];

export interface MapOptimizationDialogProps {
  open: boolean;
  kind: MapOptimizationKind;
  actors: readonly EditorActor[];
  selectedIds: readonly number[];
  regionBox?: CellBox | null;
  /** Linked suite members are visible overlap keepers but are never deleted. */
  protectedIds?: readonly number[];
  items?: readonly ItemCatalogEntry[] | null;
  assets?: AssetLookup | null;
  icons?: IconLibrary | null;
  recentItemIds?: readonly number[];
  itemNames?: ReadonlyMap<number, string> | null;
  busy: boolean;
  onClose(): void;
  onApply(ids: readonly number[], label: string): boolean | void;
}

function conciseNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  return String(Number(value.toFixed(3)));
}

function actorPosition(transform: EditorTransform): string {
  if (transform.mode === 1) {
    return `位置：格 (${transform.cell.map(conciseNumber).join(", ")})`;
  }
  return `位置：(${transform.location.map(conciseNumber).join(", ")}) cm`;
}

function itemLabel(itemId: number, itemNames: MapOptimizationDialogProps["itemNames"]): string {
  const name = itemNames?.get(itemId)?.trim();
  return name ? `ItemID ${itemId} · ${name}` : `ItemID ${itemId}`;
}

/** A map can contain an ItemID absent from an optional or older local catalog. */
function unknownCatalogItem(itemId: number, name: string): ItemCatalogEntry {
  return {
    id: itemId,
    name,
    description: "当前地图中的未收录物品",
    blueprint: "",
    category: "地图物品",
    colorable: false,
    order: itemId,
    maxCount: 0,
    unlockType: "DefaultUnlock",
    transformMode: 1,
    icon: "",
    customProperty: [],
    customDefaults: [],
    connectItemId: 0,
    childItemId: 0,
    paramScale: null,
  };
}

function activateAdjacentRadio(event: React.KeyboardEvent<HTMLButtonElement>): void {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  const buttons = [...(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])]
    .filter((button) => !button.disabled);
  if (buttons.length === 0) return;
  const current = Math.max(0, buttons.indexOf(event.currentTarget));
  const next = event.key === "Home"
    ? 0
    : event.key === "End"
      ? buttons.length - 1
      : (current + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[next].focus();
  buttons[next].click();
}

/** Preview and apply the destructive map optimizations without mutating the model directly. */
export function MapOptimizationDialog(props: MapOptimizationDialogProps) {
  const fieldId = useId();
  const dialogRef = useRef<HTMLElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const [scope, setScope] = useState<OptimizationScope>(() => (
    props.selectedIds.length > 0 || props.regionBox ? "selection" : "all"
  ));
  const [filterMode, setFilterMode] = useState<ItemFilterMode>("exclude");
  const [itemIds, setItemIds] = useState<number[]>([]);
  const [modelMode, setModelMode] = useState<ModelOptimizationMode>("hollow");
  const [keeperIds, setKeeperIds] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [scanResult, setScanResult] = useState<OptimizationScanResult | null>(null);

  const hasSelection = props.selectedIds.length > 0 || props.regionBox !== null && props.regionBox !== undefined;
  const effectiveScope: OptimizationScope = scope === "selection" && !hasSelection ? "all" : scope;
  const selectedIdSet = useMemo(() => new Set(props.selectedIds), [props.selectedIds]);
  const protectedIdSet = useMemo(() => new Set(props.protectedIds ?? []), [props.protectedIds]);
  const selectionActors = useMemo(() => (
    props.regionBox
      ? props.actors.filter((actor) => boxContains(props.regionBox as CellBox, actorCell(actor.transform)))
      : props.actors.filter((actor) => selectedIdSet.has(actor.id))
  ), [props.actors, props.regionBox, selectedIdSet]);
  const scopedActors = effectiveScope === "selection" ? selectionActors : props.actors;
  const protectedScopedCount = useMemo(
    () => scopedActors.filter((actor) => protectedIdSet.has(actor.id)).length,
    [protectedIdSet, scopedActors],
  );
  const modelActors = useMemo(
    () => scopedActors.filter((actor) => !protectedIdSet.has(actor.id)),
    [protectedIdSet, scopedActors],
  );
  const actorById = useMemo(() => new Map(props.actors.map((actor) => [actor.id, actor])), [props.actors]);
  const selectableItems = useMemo(() => {
    const byId = new Map<number, ItemCatalogEntry>();
    for (const item of props.items ?? []) {
      if (item.id === MOSA_SETTINGS_ITEM_ID) continue;
      const name = item.name.trim() || props.itemNames?.get(item.id)?.trim() || `ItemID ${item.id}`;
      byId.set(item.id, name === item.name ? item : { ...item, name });
    }
    for (const actor of props.actors) {
      if (actor.itemId === MOSA_SETTINGS_ITEM_ID || byId.has(actor.itemId)) continue;
      const name = props.itemNames?.get(actor.itemId)?.trim() || `ItemID ${actor.itemId}`;
      byId.set(actor.itemId, unknownCatalogItem(actor.itemId, name));
    }
    return byId.size === 0 && props.items == null ? null : [...byId.values()];
  }, [props.actors, props.itemNames, props.items]);
  const listedItemIds = itemIds;
  const currentDeduplicateScan = scanResult?.kind === "deduplicate"
    && scanResult.actors === scopedActors
    && scanResult.filterMode === filterMode
    && scanResult.itemIds === listedItemIds
    ? scanResult
    : null;
  const currentModelScan = scanResult?.kind === "model"
    && scanResult.actors === modelActors
    && scanResult.mode === modelMode
    ? scanResult
    : null;
  const scanning = props.open && (props.kind === "deduplicate"
    ? currentDeduplicateScan === null
    : currentModelScan === null);
  const overlapGroups = currentDeduplicateScan?.groups ?? EMPTY_OVERLAP_GROUPS;
  const modelRemovalIds = currentModelScan?.removalIds ?? EMPTY_REMOVAL_IDS;
  const processableModelBlockCount = currentModelScan?.processableCount ?? 0;

  function keeperId(group: (typeof overlapGroups)[number]): number | null {
    const chosen = keeperIds.get(group.key);
    if (chosen !== undefined && group.actors.some((actor) => actor.id === chosen)) return chosen;
    return group.actors[0]?.id ?? null;
  }

  const deduplicateRemovalIds = useMemo(
    () => findOverlapRemovalIds(overlapGroups, keeperIds, protectedIdSet),
    [keeperIds, overlapGroups, protectedIdSet],
  );
  const removalIds = props.kind === "deduplicate" ? deduplicateRemovalIds : modelRemovalIds;
  const title = props.kind === "deduplicate" ? "方块重叠去重" : "模型调优";
  const actionLabel = props.kind === "deduplicate"
    ? "方块重叠去重"
    : modelMode === "hollow" ? "模型抽空" : "模型壳化";

  useEffect(() => {
    if (!props.open) return;
    setScope(props.selectedIds.length > 0 || props.regionBox ? "selection" : "all");
    setFilterMode("exclude");
    setItemIds([]);
    setModelMode("hollow");
    setKeeperIds(new Map());
  }, [props.kind, props.open, props.regionBox, props.selectedIds.length]);

  useEffect(() => {
    if (!props.open || props.kind !== "deduplicate") return;
    let current = true;
    // Scanning can be linear in the whole map. Leaving the render task first
    // lets the modal and its progress state paint before that main-thread work.
    const timeout = window.setTimeout(() => {
      const groups = findOverlapGroups(scopedActors, { mode: filterMode, itemIds: listedItemIds });
      if (current) setScanResult({
        kind: "deduplicate",
        actors: scopedActors,
        filterMode,
        itemIds: listedItemIds,
        groups,
      });
    }, 0);
    return () => {
      current = false;
      window.clearTimeout(timeout);
    };
  }, [filterMode, listedItemIds, props.kind, props.open, scopedActors]);

  useEffect(() => {
    if (!props.open || props.kind !== "model") return;
    let current = true;
    const timeout = window.setTimeout(() => {
      const removalIds = findModelOptimizationRemovalIds(modelActors, modelMode);
      const processableCount = modelActors.filter(isModelOptimizationActor).length;
      if (current) setScanResult({
        kind: "model",
        actors: modelActors,
        mode: modelMode,
        removalIds,
        processableCount,
      });
    }, 0);
    return () => {
      current = false;
      window.clearTimeout(timeout);
    };
  }, [modelActors, modelMode, props.kind, props.open]);

  useEffect(() => {
    if (!props.open) setScanResult(null);
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    returnFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      const previous = returnFocusRef.current;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      returnFocusRef.current = null;
    };
  }, [props.open]);

  useEffect(() => {
    if (!props.open) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (document.querySelector('[data-shortcut-help="true"]')) return;
      if (event.key === "Escape") {
        // 中文：帮助气泡展开时先让 Escape 关闭它，而不是关整个弹窗。
        if (dialogRef.current?.querySelector(CONTEXT_HELP_OPEN_SELECTOR)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!props.busy) props.onClose();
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
  }, [props.busy, props.onClose, props.open]);

  if (!props.open) return null;

  const apply = (): void => {
    if (props.busy || scanning || removalIds.length === 0) return;
    if (props.onApply(removalIds, actionLabel) !== false) props.onClose();
  };
  const close = (): void => { if (!props.busy) props.onClose(); };
  const TitleIcon = props.kind === "deduplicate" ? Boxes : Layers3;

  return <div
    className="modal-backdrop selection-parameters-backdrop map-optimization-backdrop"
    role="presentation"
    onMouseDown={(event) => { if (isPrimaryButton(event)) close(); }}
  >
    <section
      className="selection-parameters-dialog map-optimization-dialog"
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${fieldId}-title`}
      aria-describedby={`${fieldId}-summary`}
      aria-busy={props.busy || scanning}
      data-map-optimization={props.kind}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape" && dialogRef.current?.querySelector(CONTEXT_HELP_OPEN_SELECTOR)) return;
        if (!shortcutMatches(event.nativeEvent, "help", useShortcutStore.getState().bindings)) {
          event.stopPropagation();
        }
      }}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <header className="dialog-header map-optimization-header">
        <div className="selection-parameters-title map-optimization-title">
          <TitleIcon size={18} aria-hidden="true" />
          <div>
            <h2 id={`${fieldId}-title`}>{title}</h2>
            <span>{effectiveScope === "selection" ? "选区" : "全图"} · {scopedActors.length.toLocaleString()} 个物件</span>
          </div>
        </div>
        <button className="icon-button" type="button" title="关闭" aria-label="关闭" disabled={props.busy} onClick={close}><X size={18} /></button>
      </header>

      <div className="selection-parameters-body map-optimization-body">
        <p id={`${fieldId}-summary`} className="visually-hidden">
          {scanning
            ? `${title}，当前范围 ${scopedActors.length} 个物件，正在扫描。`
            : `${title}，当前范围 ${scopedActors.length} 个物件，将删除 ${removalIds.length} 个方块。`}
        </p>

        <section className="settings-section map-optimization-scope" aria-labelledby={`${fieldId}-scope-heading`}>
          <h3 id={`${fieldId}-scope-heading`}>处理范围</h3>
          <div className="setting-row map-optimization-setting-row">
            <div className="setting-copy">
              <div className="map-optimization-setting-label">
                <span id={`${fieldId}-scope-label`}>检测范围</span>
                <ContextHelp className="map-optimization-context-help" label="检测范围详细说明">
                  “选区”只检测当前选中的物件，“全图”会扫描整张地图。此设置不会改变视口中的选择。
                </ContextHelp>
              </div>
            </div>
            <div className="setting-control">
              <div className="setting-segmented map-optimization-segmented" role="radiogroup" aria-labelledby={`${fieldId}-scope-label`}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={effectiveScope === "selection"}
                  tabIndex={effectiveScope === "selection" ? 0 : -1}
                  disabled={props.busy || !hasSelection}
                  title={hasSelection ? `检测选区内的 ${selectionActors.length} 个物件` : "当前没有选区"}
                  onClick={() => setScope("selection")}
                  onKeyDown={activateAdjacentRadio}
                ><MousePointer2 size={14} aria-hidden="true" />选区 ({selectionActors.length})</button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={effectiveScope === "all"}
                  tabIndex={effectiveScope === "all" ? 0 : -1}
                  disabled={props.busy}
                  onClick={() => setScope("all")}
                  onKeyDown={activateAdjacentRadio}
                ><MapIcon size={14} aria-hidden="true" />全图 ({props.actors.length})</button>
              </div>
            </div>
          </div>
        </section>

        {props.kind === "deduplicate" ? <>
          <section className="settings-section map-optimization-filter" aria-labelledby={`${fieldId}-filter-heading`}>
            <h3 id={`${fieldId}-filter-heading`}>物品筛选</h3>
            <div className="setting-row map-optimization-setting-row">
              <div className="setting-copy">
                <div className="map-optimization-setting-label">
                  <span id={`${fieldId}-filter-label`}>名单模式</span>
                  <ContextHelp className="map-optimization-context-help" label="名单模式详细说明">
                    “仅名单”只检测列出的 ItemID；“非名单”检测名单以外的物品。
                  </ContextHelp>
                </div>
              </div>
              <div className="setting-control">
                <div className="setting-segmented map-optimization-segmented" role="radiogroup" aria-labelledby={`${fieldId}-filter-label`}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={filterMode === "only"}
                    tabIndex={filterMode === "only" ? 0 : -1}
                    disabled={props.busy}
                    onClick={() => setFilterMode("only")}
                    onKeyDown={activateAdjacentRadio}
                  ><ListFilter size={14} aria-hidden="true" />仅名单</button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={filterMode === "exclude"}
                    tabIndex={filterMode === "exclude" ? 0 : -1}
                    disabled={props.busy}
                    onClick={() => setFilterMode("exclude")}
                    onKeyDown={activateAdjacentRadio}
                  ><ScanSearch size={14} aria-hidden="true" />非名单</button>
                </div>
              </div>
            </div>
            <div className="setting-row map-optimization-setting-row map-optimization-item-row">
              <div className="setting-copy">
                <div className="map-optimization-setting-label">
                  <span>ItemID 名单</span>
                  <ContextHelp className="map-optimization-context-help" label="ItemID 名单详细说明">
                    从下方物品列表中选择；名单会按照上方选择的模式参与筛选。
                  </ContextHelp>
                  <span className="map-optimization-item-count" role="status">
                    {listedItemIds.length} 个
                  </span>
                </div>
              </div>
              <div className="setting-control">
                <ItemSelectionList
                  selectionMode="multiple"
                  items={selectableItems}
                  assets={props.assets ?? null}
                  icons={props.icons ?? null}
                  recentItemIds={props.recentItemIds}
                  selectedItemIds={itemIds}
                  disabled={props.busy}
                  className="map-optimization-item-picker"
                  ariaLabel="优化物品名单"
                  searchAriaLabel="搜索优化物品"
                  unavailableMessage="物品表未加载，且当前地图中没有可选物品。"
                  onSelectionChange={setItemIds}
                />
              </div>
            </div>
          </section>

          <section className="settings-section map-optimization-results" aria-labelledby={`${fieldId}-results-heading`}>
            <h3 id={`${fieldId}-results-heading`}>重叠检测结果</h3>
            {scanning ? <div className="settings-empty map-optimization-empty map-optimization-scanning" role="status">
              <Loader2 className="map-setting-spinner" size={16} aria-hidden="true" />正在扫描重叠方块...
            </div> : scopedActors.length === 0 ? <div className="settings-empty map-optimization-empty">
              <MousePointer2 size={16} aria-hidden="true" />当前范围内没有物件。
            </div> : overlapGroups.length === 0 ? <div className="settings-empty map-optimization-empty">
              <ScanSearch size={16} aria-hidden="true" />没有找到符合当前筛选条件的重叠方块。
            </div> : <>
              <p className="settings-note" role="status">
                命中 {overlapGroups.length} 组，共将删除 {deduplicateRemovalIds.length} 个方块。请为每组选择一个要保留的物件。
              </p>
              <ol className="settings-roots map-optimization-groups">
                {overlapGroups.map((group, groupIndex) => {
                  const keep = keeperId(group);
                  const protectedMembers = group.actors.filter((actor) => protectedIdSet.has(actor.id));
                  const firstActor = group.actors[0];
                  return <li className="settings-root map-optimization-group" key={group.key}>
                    <div className="settings-root-copy map-optimization-group-copy">
                      <strong>重叠组 {groupIndex + 1} · {group.actors.length} 个方块</strong>
                      <small>{firstActor ? actorPosition(firstActor.transform) : "位置未知"}</small>
                      {protectedMembers.length > 0 ? <p className="settings-note map-optimization-protected">
                        已保留 {protectedMembers.length} 个功能套件链接成员；只删除本组其他重叠物件。
                      </p> : <><label htmlFor={`${fieldId}-keeper-${groupIndex}`}>保留物件</label>
                      <select
                        id={`${fieldId}-keeper-${groupIndex}`}
                        className="setting-select map-optimization-keeper"
                        value={keep ?? ""}
                        disabled={props.busy || keep === null}
                        onChange={(event) => {
                          const actorId = Number(event.currentTarget.value);
                          setKeeperIds((current) => {
                            const next = new Map(current);
                            next.set(group.key, actorId);
                            return next;
                          });
                        }}
                      >
                        {group.actors.map((actor) => {
                          const fullActor = actorById.get(actor.id);
                          return <option key={actor.id} value={actor.id}>
                            {itemLabel(actor.itemId, props.itemNames)} · ActorID {fullActor?.actorId ?? "-"} · 记录ID {actor.id}
                          </option>;
                        })}
                      </select></>}
                      <ul className="settings-keys map-optimization-actors">
                        {group.actors.map((actor) => {
                          const fullActor = actorById.get(actor.id);
                          const kept = protectedMembers.length > 0
                            ? protectedIdSet.has(actor.id)
                            : actor.id === keep;
                          return <li className={kept ? "is-kept" : undefined} key={actor.id}>
                            <span>{itemLabel(actor.itemId, props.itemNames)}</span>
                            <span>ActorID {fullActor?.actorId ?? "-"} · 记录ID {actor.id} · {actorPosition(actor.transform)}</span>
                          </li>;
                        })}
                      </ul>
                    </div>
                  </li>;
                })}
              </ol>
            </>}
          </section>
        </> : <>
          <section className="settings-section map-optimization-mode" aria-labelledby={`${fieldId}-mode-heading`}>
            <h3 id={`${fieldId}-mode-heading`}>优化方式</h3>
            <div className="setting-row map-optimization-setting-row">
              <div className="setting-copy">
                <div className="map-optimization-setting-label">
                  <span id={`${fieldId}-mode-label`}>模型处理模式</span>
                  <ContextHelp className="map-optimization-context-help" label="模型处理模式详细说明">
                    {modelMode === "hollow"
                      ? "抽空会删除封闭模型内部的方块，同时保留模型的外部结构。"
                      : "壳化会简化模型，只保留最外层的轮廓方块。"}
                  </ContextHelp>
                </div>
              </div>
              <div className="setting-control">
                <div className="setting-segmented map-optimization-segmented" role="radiogroup" aria-labelledby={`${fieldId}-mode-label`}>
                  <button
                    type="button"
                  role="radio"
                  aria-checked={modelMode === "hollow"}
                  tabIndex={modelMode === "hollow" ? 0 : -1}
                    disabled={props.busy}
                  onClick={() => setModelMode("hollow")}
                  onKeyDown={activateAdjacentRadio}
                  ><Box size={14} aria-hidden="true" />模型抽空</button>
                  <button
                    type="button"
                  role="radio"
                  aria-checked={modelMode === "shell"}
                  tabIndex={modelMode === "shell" ? 0 : -1}
                    disabled={props.busy}
                  onClick={() => setModelMode("shell")}
                  onKeyDown={activateAdjacentRadio}
                  ><Layers3 size={14} aria-hidden="true" />模型壳化</button>
                </div>
              </div>
            </div>
          </section>

          <section className="settings-section map-optimization-results" aria-labelledby={`${fieldId}-model-results-heading`}>
            <h3 id={`${fieldId}-model-results-heading`}>优化预览</h3>
            <dl className="settings-facts map-optimization-facts" aria-live="polite">
              <div><dt>范围内物件</dt><dd>{scopedActors.length.toLocaleString()}</dd></div>
              <div><dt>可处理单位方块</dt><dd>{scanning ? "扫描中..." : processableModelBlockCount.toLocaleString()}</dd></div>
              <div><dt>将删除</dt><dd>{scanning ? "扫描中..." : `${modelRemovalIds.length.toLocaleString()} 个方块`}</dd></div>
            </dl>
            {protectedScopedCount > 0 ? <p className="settings-note map-optimization-protected">
              已保护 {protectedScopedCount} 个功能套件链接成员，它们不参与模型删除。
            </p> : null}
            {scanning ? <div className="settings-empty map-optimization-empty map-optimization-scanning" role="status">
              <Loader2 className="map-setting-spinner" size={16} aria-hidden="true" />正在扫描模型结构...
            </div> : scopedActors.length === 0 ? <div className="settings-empty map-optimization-empty">
              <MousePointer2 size={16} aria-hidden="true" />当前范围内没有物件。
            </div> : processableModelBlockCount === 0 ? <div className="settings-empty map-optimization-empty">
              <Box size={16} aria-hidden="true" />当前范围内没有经过几何验证的单位方块。
            </div> : modelRemovalIds.length === 0 ? <div className="settings-empty map-optimization-empty">
              <Layers3 size={16} aria-hidden="true" />当前模型在此模式下没有可删除的内部方块。
            </div> : <p className="settings-warning" role="status">
              <Trash2 size={15} aria-hidden="true" />确认后会删除 {modelRemovalIds.length.toLocaleString()} 个方块；其他变换模式与地图设置不会改变。
            </p>}
          </section>
        </>}
      </div>

      <footer className="dialog-footer map-optimization-footer">
        <button className="secondary-command" type="button" disabled={props.busy} onClick={close}>取消</button>
        <button
          className="primary-command is-danger map-optimization-apply"
          type="button"
          disabled={props.busy || scanning || removalIds.length === 0}
          onClick={apply}
        >{props.busy
          ? <><Loader2 className="map-setting-spinner" size={15} aria-hidden="true" />正在处理...</>
          : scanning
            ? <><Loader2 className="map-setting-spinner" size={15} aria-hidden="true" />正在扫描...</>
          : <><Trash2 size={15} aria-hidden="true" />删除 {removalIds.length.toLocaleString()} 个方块</>}</button>
      </footer>
    </section>
  </div>;
}
