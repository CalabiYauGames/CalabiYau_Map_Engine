// 中文：世界编辑器预览：场景结构、预制件库与放置目录的标签工作区。
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Box,
  Boxes,
  ChevronDown,
  Copy,
  Download,
  Ellipsis,
  MoveRight,
  Package,
  PackagePlus,
  Pencil,
  RefreshCw,
  RotateCw,
  Scaling,
  Search,
  Trash2,
  Ungroup,
  Unlink,
  Upload,
} from "lucide-react";
import { NameDialog } from "../workspace/NameDialog";
import { TreeContextMenu, type TreeMenuItem } from "../workspace/TreeContextMenu";
import { CurrentMapStructure } from "../workspace/CurrentMapStructure";
import type { IconLibrary } from "../../api/loadIconLibrary";
import {
  EMPTY_CURRENT_MAP_STRUCTURE,
  type CurrentMapStructureModel,
  type CurrentMapStructureSelectionTarget,
} from "../workspace/currentMapStructureModel";
import type { EditTool } from "../../state/editorStore";

export type PreviewCollectionState = "ready" | "loading" | "error";

export type ObjectTransformKind = "translate" | "rotate" | "scale";

export interface ObjectTransformCapability {
  readonly kind: ObjectTransformKind;
  readonly unavailableCount: number;
}

export interface ObjectPreviewItem {
  readonly id: string;
  readonly name: string;
  readonly memberCount: number;
  readonly transformStatus: "full" | "limited" | "blocked";
  readonly transformCapabilities: readonly ObjectTransformCapability[];
  readonly message?: string;
}

export interface PrefabPreviewItem {
  readonly id: string;
  readonly name: string;
  readonly memberCount: number;
  readonly objectCount: number;
  readonly looseStructureCount: number;
  readonly instanceCount: number;
  readonly contentRevision: number;
  readonly status: "ready" | "editing" | "updating" | "broken" | "error";
  readonly instanceIds?: readonly string[];
  readonly message?: string;
}

export interface ProjectPreviewModel {
  readonly state: PreviewCollectionState;
  readonly error?: string;
  readonly readOnlyReason?: string;
  readonly objects: readonly ObjectPreviewItem[];
  readonly prefabs: readonly PrefabPreviewItem[];
}

export interface PrefabInstanceObjectPreviewSelection {
  readonly key: string;
  readonly instanceId: string;
  readonly objectId: string;
  readonly name: string;
  readonly memberCount: number;
}

export interface ProjectPreviewSelection {
  readonly actorCount: number;
  readonly objectCount: number;
  readonly looseStructureCount: number;
  readonly partialObjectCount: number;
  readonly prefabInstanceCount?: number;
  readonly selectedActorIds?: readonly string[];
  readonly selectedObjectIds?: readonly string[];
  readonly selectedPrefabInstanceIds?: readonly string[];
  readonly selectedPrefabInstanceObject?: PrefabInstanceObjectPreviewSelection;
}

export interface ProjectPreviewCommands {
  readonly selection: ProjectPreviewSelection;
  readonly disabled?: boolean;
  onCreateObject(name: string): void;
  onCreatePrefabFromSelection(name: string): void;
  onTransformObject(objectId: string, kind: "translate" | "rotate" | "scale"): void;
  onCopyObject?(objectId: string): void;
  onDeleteObject?(objectId: string): void;
  onUnpackObject(objectId: string): void;
  onCreatePrefab(objectId: string, name: string): void;
  onReplaceObjectWithPrefab?(objectId: string): void;
  onBeginPrefabPlacement(definitionId: string): void;
  onEditPrefab?(definitionId: string): void;
  onDetachPrefabInstance(instanceId: string): void;
  onCopyPrefabInstance?(instanceId: string): void;
  onTransformPrefabInstance?(instanceId: string, kind: "translate" | "rotate" | "scale"): void;
  onDeletePrefabInstance?(instanceId: string): void;
  onUpdatePrefabFromSelection?(definitionId: string): void;
  onPropagatePrefab(definitionId: string): void;
  onDeletePrefab(definitionId: string): void;
  onExportPrefabDefinition?(definitionId: string): void;
  onImportUgcp?(file: File): void;
}

export const EMPTY_PROJECT_PREVIEW: ProjectPreviewModel = Object.freeze({
  state: "ready",
  objects: Object.freeze([]),
  prefabs: Object.freeze([]),
});

type PreviewTab = "scene" | "prefabs" | "placement";
type NamingState =
  | { readonly kind: "object" }
  | { readonly kind: "selection-prefab" }
  | { readonly kind: "object-prefab"; readonly objectId: string; readonly initialValue: string };
type MenuState =
  | { readonly kind: "object"; readonly item: ObjectPreviewItem; readonly x: number; readonly y: number; readonly returnFocusTo: HTMLElement }
  | { readonly kind: "prefab"; readonly item: PrefabPreviewItem; readonly x: number; readonly y: number; readonly returnFocusTo: HTMLElement };

function objectStatusLabel(status: ObjectPreviewItem["transformStatus"]): string {
  if (status === "full") return "可整体变换";
  if (status === "limited") return "部分变换受限";
  return "无法整体变换";
}

function prefabStatusLabel(status: PrefabPreviewItem["status"]): string {
  switch (status) {
    case "editing": return "编辑中";
    case "updating": return "同步中";
    case "broken": return "定义缺失";
    case "error": return "错误";
    default: return "可用";
  }
}

function entityNameError(value: string): string | null {
  if (value.length > 64) return "名称不能超过 64 个字符。";
  if (/[\u0000-\u001f<>]/.test(value)) return "名称不能包含控制字符、< 或 >。";
  return null;
}

function matchesQuery(item: { readonly id: string; readonly name: string }, query: string): boolean {
  if (!query) return true;
  const needle = query.toLocaleLowerCase("zh-CN");
  return item.name.toLocaleLowerCase("zh-CN").includes(needle)
    || item.id.toLocaleLowerCase("zh-CN").includes(needle);
}

function formatCount(value: number): string {
  return value.toLocaleString("zh-CN");
}

function selectionSummary(selection: ProjectPreviewSelection): string {
  if (selection.partialObjectCount > 0) {
    return `请完整选择 ${formatCount(selection.partialObjectCount)} 个对象`;
  }
  if (selection.selectedPrefabInstanceObject) {
    return `已选择实例内对象 ${selection.selectedPrefabInstanceObject.name}`;
  }
  const parts: string[] = [];
  if (selection.objectCount > 0) parts.push(`${formatCount(selection.objectCount)} 个对象`);
  if (selection.looseStructureCount > 0) {
    parts.push(`${formatCount(selection.looseStructureCount)} 个游离结构体`);
  }
  if ((selection.prefabInstanceCount ?? 0) > 0) {
    parts.push(`${formatCount(selection.prefabInstanceCount ?? 0)} 个预制件实例`);
  }
  return parts.length > 0 ? `已选择 ${parts.join(" · ")}` : "未选择对象或结构体";
}

/** Resolve only a single, complete Object selection with no extra structures or Prefab content. */
export function selectedWholeObjectPreview(
  model: ProjectPreviewModel,
  selection: ProjectPreviewSelection,
): ObjectPreviewItem | undefined {
  const selectedIds = selection.selectedObjectIds ?? [];
  if (selectedIds.length !== 1
    || selection.objectCount !== 1
    || selection.looseStructureCount !== 0
    || selection.partialObjectCount !== 0
    || (selection.prefabInstanceCount ?? 0) !== 0
    || (selection.selectedPrefabInstanceIds?.length ?? 0) !== 0
    || selection.selectedPrefabInstanceObject) return undefined;
  return model.objects.find((item) => item.id === selectedIds[0]);
}

function transformCapabilityLabel(kind: ObjectTransformKind): string {
  if (kind === "translate") return "移动";
  if (kind === "rotate") return "旋转";
  return "缩放";
}

function transformCapabilityIcon(kind: ObjectTransformKind) {
  if (kind === "translate") return <MoveRight size={12} aria-hidden="true" />;
  if (kind === "rotate") return <RotateCw size={12} aria-hidden="true" />;
  return <Scaling size={12} aria-hidden="true" />;
}

function ObjectTransformCapabilities({ capabilities, memberCount }: {
  capabilities: readonly ObjectTransformCapability[];
  memberCount: number;
}) {
  return <div className="project-preview-capabilities" role="list" aria-label="整体变换能力">
    {capabilities.map((capability) => {
      const label = transformCapabilityLabel(capability.kind);
      const unavailable = capability.unavailableCount > 0;
      const status = unavailable ? `受限 ${formatCount(capability.unavailableCount)}` : "可用";
      const description = unavailable
        ? `${formatCount(capability.unavailableCount)} 个结构体不支持整体${label}`
        : `全部 ${formatCount(memberCount)} 个结构体支持整体${label}`;
      return <span
        key={capability.kind}
        className={`project-preview-capability${unavailable ? " is-unavailable" : ""}`}
        role="listitem"
        title={description}
        aria-label={`${label}：${description}`}
      >
        {transformCapabilityIcon(capability.kind)}
        <span>{label}</span>
        <strong>{status}</strong>
      </span>;
    })}
  </div>;
}

function objectTransformUnavailable(item: ObjectPreviewItem, kind: ObjectTransformKind): boolean {
  return item.transformCapabilities.find((capability) => capability.kind === kind)?.unavailableCount !== 0;
}

function ObjectWholeActions({ item, commands }: {
  item: ObjectPreviewItem;
  commands?: ProjectPreviewCommands;
}) {
  if (!commands) return null;
  const disabled = Boolean(commands.disabled);
  return <div className="project-preview-whole-actions">
    <span className="project-preview-operation-scope">对象整体操作</span>
    <div className="project-preview-card-actions project-preview-entity-detail-actions">
      {commands.onCopyObject ? <button
        className="icon-button"
        type="button"
        title="复制整个对象"
        aria-label="复制整个对象"
        disabled={disabled}
        onClick={() => commands.onCopyObject?.(item.id)}
      ><Copy size={14} /></button> : null}
      <button
        className="icon-button"
        type="button"
        title="将整个对象向 X 轴移动 1 格"
        aria-label="移动整个对象"
        disabled={disabled || objectTransformUnavailable(item, "translate")}
        onClick={() => commands.onTransformObject(item.id, "translate")}
      ><MoveRight size={14} /></button>
      <button
        className="icon-button"
        type="button"
        title="将整个对象绕 Y 轴旋转 90°"
        aria-label="旋转整个对象"
        disabled={disabled || objectTransformUnavailable(item, "rotate")}
        onClick={() => commands.onTransformObject(item.id, "rotate")}
      ><RotateCw size={14} /></button>
      <button
        className="icon-button"
        type="button"
        title="将整个对象整体放大 2 倍"
        aria-label="缩放整个对象"
        disabled={disabled || objectTransformUnavailable(item, "scale")}
        onClick={() => commands.onTransformObject(item.id, "scale")}
      ><Scaling size={14} /></button>
      {commands.onDeleteObject ? <button
        className="icon-button is-danger"
        type="button"
        title="删除整个对象及其结构体"
        aria-label="删除整个对象"
        disabled={disabled}
        onClick={() => commands.onDeleteObject?.(item.id)}
      ><Trash2 size={14} /></button> : null}
    </div>
    <div className="project-preview-card-actions project-preview-object-secondary-actions">
      {commands.onReplaceObjectWithPrefab ? <button
        className="table-command"
        type="button"
        title="创建同名预制件，并用实例替换当前对象"
        disabled={disabled}
        onClick={() => commands.onReplaceObjectWithPrefab?.(item.id)}
      ><PackagePlus size={13} />转换为预制件实例</button> : null}
      <button
        className="table-command"
        type="button"
        title="移除对象分组，保留全部结构体"
        disabled={disabled}
        onClick={() => commands.onUnpackObject(item.id)}
      ><Ungroup size={13} />解散对象</button>
    </div>
  </div>;
}

export function ObjectDetail({ item, commands }: {
  item: ObjectPreviewItem;
  commands?: ProjectPreviewCommands;
}) {
  return <div className="project-preview-card is-object is-object-detail">
    <div className="project-preview-card-copy">
      <div className="project-preview-card-title">
        <span className="project-preview-entity-icon is-object" aria-hidden="true"><Boxes size={14} /></span>
        <strong title={item.name}>{item.name}</strong>
        <span className={`project-preview-status is-${item.transformStatus}`}>{objectStatusLabel(item.transformStatus)}</span>
      </div>
      <span className="project-preview-meta">对象 · {formatCount(item.memberCount)} 个结构体</span>
      <ObjectTransformCapabilities capabilities={item.transformCapabilities} memberCount={item.memberCount} />
      {item.message ? <small className="project-preview-message" title={item.message}>{item.message}</small> : null}
      <small className="project-preview-info">下方操作会保持对象分组，并作用于全部成员结构体。</small>
    </div>
    <ObjectWholeActions item={item} commands={commands} />
  </div>;
}

function openMenuAtButton(
  kind: MenuState["kind"],
  item: ObjectPreviewItem | PrefabPreviewItem,
  button: HTMLButtonElement,
): MenuState {
  const rect = button.getBoundingClientRect();
  const position = { x: rect.right - 184, y: rect.bottom + 4, returnFocusTo: button };
  return kind === "object"
    ? { kind, item: item as ObjectPreviewItem, ...position }
    : { kind, item: item as PrefabPreviewItem, ...position };
}

function ObjectCard({ item, commands, onNamePrefab, onOpenMenu }: {
  item: ObjectPreviewItem;
  commands?: ProjectPreviewCommands;
  onNamePrefab(item: ObjectPreviewItem): void;
  onOpenMenu(item: ObjectPreviewItem, button: HTMLButtonElement): void;
}) {
  return <li className="project-preview-card is-object">
    <div className="project-preview-card-copy">
      <div className="project-preview-card-title">
        <span className="project-preview-entity-icon is-object" aria-hidden="true"><Boxes size={14} /></span>
        <strong title={item.name}>{item.name}</strong>
        <span className={`project-preview-status is-${item.transformStatus}`}>{objectStatusLabel(item.transformStatus)}</span>
      </div>
      <span className="project-preview-meta">{formatCount(item.memberCount)} 个结构体</span>
      <ObjectTransformCapabilities capabilities={item.transformCapabilities} memberCount={item.memberCount} />
      {item.message ? <small className="project-preview-message" title={item.message}>{item.message}</small> : null}
    </div>
    {commands ? <div className="project-preview-card-actions">
      <button className="table-command" type="button" disabled={commands.disabled} onClick={() => onNamePrefab(item)}>
        <PackagePlus size={13} aria-hidden="true" />保存为预制件
      </button>
      <button
        className="icon-button project-preview-more"
        type="button"
        title={`更多对象操作：${item.name}`}
        aria-label={`更多对象操作：${item.name}`}
        aria-haspopup="menu"
        disabled={commands.disabled}
        onClick={(event) => onOpenMenu(item, event.currentTarget)}
      ><Ellipsis size={16} /></button>
    </div> : null}
  </li>;
}

function InstanceActions({ item, instanceId, index, commands }: {
  item: PrefabPreviewItem;
  instanceId: string;
  index: number;
  commands: ProjectPreviewCommands;
}) {
  const blocked = commands.disabled || item.status === "broken";
  return <li className="project-preview-instance">
    <span title={instanceId}>实例 {index + 1}</span>
    <div className="project-preview-instance-actions">
      {commands.onCopyPrefabInstance ? <button
        className="icon-button"
        type="button"
        title="复制实例"
        aria-label={`复制预制件实例 ${index + 1}`}
        disabled={blocked}
        onClick={() => commands.onCopyPrefabInstance?.(instanceId)}
      ><Copy size={13} /></button> : null}
      {commands.onTransformPrefabInstance ? <>
        <button className="icon-button" type="button" title="向 X 轴移动 1 格" aria-label={`移动预制件实例 ${index + 1}`} disabled={blocked} onClick={() => commands.onTransformPrefabInstance?.(instanceId, "translate")}><MoveRight size={13} /></button>
        <button className="icon-button" type="button" title="绕 Y 轴旋转 90°" aria-label={`旋转预制件实例 ${index + 1}`} disabled={blocked} onClick={() => commands.onTransformPrefabInstance?.(instanceId, "rotate")}><RotateCw size={13} /></button>
        <button className="icon-button" type="button" title="整体放大 2 倍" aria-label={`缩放预制件实例 ${index + 1}`} disabled={blocked} onClick={() => commands.onTransformPrefabInstance?.(instanceId, "scale")}><Scaling size={13} /></button>
      </> : null}
      <button className="icon-button" type="button" title="解除关联并恢复内部对象与游离结构体" aria-label={`解除预制件实例 ${index + 1} 的关联`} disabled={blocked} onClick={() => commands.onDetachPrefabInstance(instanceId)}><Unlink size={13} /></button>
      {commands.onDeletePrefabInstance ? <button className="icon-button is-danger" type="button" title="删除实例" aria-label={`删除预制件实例 ${index + 1}`} disabled={commands.disabled} onClick={() => commands.onDeletePrefabInstance?.(instanceId)}><Trash2 size={13} /></button> : null}
    </div>
  </li>;
}

function PrefabCard({ item, commands, placementActive, onOpenMenu }: {
  item: PrefabPreviewItem;
  commands?: ProjectPreviewCommands;
  placementActive: boolean;
  onOpenMenu(item: PrefabPreviewItem, button: HTMLButtonElement): void;
}) {
  return <li className={`project-preview-card is-prefab is-${item.status}${placementActive ? " is-placement-active" : ""}`}>
    <div className="project-preview-card-copy">
      <div className="project-preview-card-title">
        <span className="project-preview-entity-icon is-prefab" aria-hidden="true"><Package size={14} /></span>
        <strong title={item.name}>{item.name}</strong>
        <span className={`project-preview-status is-${item.status}`}>{prefabStatusLabel(item.status)}</span>
      </div>
      <span className="project-preview-meta">{formatCount(item.objectCount)} 个对象 + {formatCount(item.looseStructureCount)} 个结构体 · {formatCount(item.instanceCount)} 个实例 · 版本 {item.contentRevision}</span>
      {item.message ? <small className="project-preview-message" title={item.message}>{item.message}</small> : null}
    </div>
    {commands ? <div className="project-preview-card-actions">
      <button
        className={`table-command${placementActive ? " is-placement-active" : ""}`}
        type="button"
        aria-label={`${placementActive ? "取消放置" : "开始放置"}预制件：${item.name}`}
        aria-pressed={placementActive}
        disabled={commands.disabled || item.status === "broken"}
        onClick={() => commands.onBeginPrefabPlacement(item.id)}
      >
        <Box size={13} aria-hidden="true" />{placementActive ? "取消放置" : "开始放置"}
      </button>
      {commands.onEditPrefab ? <button
        className="icon-button"
        type="button"
        title={`编辑预制件：${item.name}`}
        aria-label={`编辑预制件：${item.name}`}
        disabled={commands.disabled || item.status === "broken"}
        onClick={() => commands.onEditPrefab?.(item.id)}
      ><Pencil size={14} /></button> : null}
      <button
        className="icon-button project-preview-more"
        type="button"
        title={`更多预制件操作：${item.name}`}
        aria-label={`更多预制件操作：${item.name}`}
        aria-haspopup="menu"
        disabled={commands.disabled}
        onClick={(event) => onOpenMenu(item, event.currentTarget)}
      ><Ellipsis size={16} /></button>
    </div> : null}
    {item.instanceIds?.length && commands ? <details className="project-preview-instances">
      <summary><ChevronDown size={13} aria-hidden="true" />{formatCount(item.instanceIds.length)} 个实例</summary>
      <ul>{item.instanceIds.map((instanceId, index) => <InstanceActions key={instanceId} item={item} instanceId={instanceId} index={index} commands={commands} />)}</ul>
    </details> : null}
  </li>;
}

function EmptyPrefabCollection({ filtered }: { filtered: boolean }) {
  return <div className="project-preview-empty">
    <Package size={26} aria-hidden="true" />
    <p>{filtered ? "没有匹配的预制件。" : "预制件库为空。"}</p>
  </div>;
}

function PrefabInstanceWholeActions({ item, instanceId, commands, showScope = false }: {
  item: PrefabPreviewItem | undefined;
  instanceId: string;
  commands?: ProjectPreviewCommands;
  showScope?: boolean;
}) {
  if (!commands) return null;
  const blocked = commands.disabled || !item || item.status === "broken";
  return <div className="project-preview-whole-actions">
    {showScope ? <span className="project-preview-operation-scope">预制件整体操作</span> : null}
    <div className="project-preview-card-actions project-preview-entity-detail-actions">
      {commands.onCopyPrefabInstance ? <button className="icon-button" type="button" title="复制整个实例" aria-label="复制整个预制件实例" disabled={blocked} onClick={() => commands.onCopyPrefabInstance?.(instanceId)}><Copy size={14} /></button> : null}
      {commands.onTransformPrefabInstance ? <>
        <button className="icon-button" type="button" title="将整个实例向 X 轴移动 1 格" aria-label="移动整个预制件实例" disabled={blocked} onClick={() => commands.onTransformPrefabInstance?.(instanceId, "translate")}><MoveRight size={14} /></button>
        <button className="icon-button" type="button" title="将整个实例绕 Y 轴旋转 90°" aria-label="旋转整个预制件实例" disabled={blocked} onClick={() => commands.onTransformPrefabInstance?.(instanceId, "rotate")}><RotateCw size={14} /></button>
        <button className="icon-button" type="button" title="将整个实例整体放大 2 倍" aria-label="缩放整个预制件实例" disabled={blocked} onClick={() => commands.onTransformPrefabInstance?.(instanceId, "scale")}><Scaling size={14} /></button>
      </> : null}
      <button className="table-command" type="button" title="解除整个实例与预制件定义的关联" disabled={blocked} onClick={() => commands.onDetachPrefabInstance(instanceId)}><Unlink size={13} />解除关联</button>
      {commands.onDeletePrefabInstance ? <button className="icon-button is-danger" type="button" title="删除整个实例" aria-label="删除整个预制件实例" disabled={commands.disabled} onClick={() => commands.onDeletePrefabInstance?.(instanceId)}><Trash2 size={14} /></button> : null}
    </div>
  </div>;
}

export function PrefabInstanceDetail({ item, instanceId, commands }: {
  item: PrefabPreviewItem | undefined;
  instanceId: string;
  commands?: ProjectPreviewCommands;
}) {
  const instanceIndex = item?.instanceIds?.indexOf(instanceId) ?? -1;
  const label = item ? `${item.name} · 实例 ${instanceIndex >= 0 ? instanceIndex + 1 : ""}`.trim() : "预制件实例";
  return <div className={`project-preview-card is-prefab-instance${item ? ` is-${item.status}` : " is-broken"}`}>
    <div className="project-preview-card-copy">
      <div className="project-preview-card-title">
        <span className="project-preview-entity-icon is-prefab-instance" aria-hidden="true"><Box size={14} /></span>
        <strong title={label}>{label}</strong>
        <span className={`project-preview-status is-${item?.status ?? "broken"}`}>{item ? prefabStatusLabel(item.status) : "定义缺失"}</span>
      </div>
      <span className="project-preview-meta">预制件实例 · {item ? `${formatCount(item.memberCount)} 个结构体 · 版本 ${item.contentRevision}` : "无法解析定义"}</span>
      <small className="project-preview-message">实例会随预制件定义刷新；解除关联后恢复为内部对象与游离结构体。</small>
    </div>
    <PrefabInstanceWholeActions item={item} instanceId={instanceId} commands={commands} />
  </div>;
}

export function PrefabInstanceObjectDetail({ selection, item, commands }: {
  selection: PrefabInstanceObjectPreviewSelection;
  item: PrefabPreviewItem | undefined;
  commands?: ProjectPreviewCommands;
}) {
  const instanceIndex = item?.instanceIds?.indexOf(selection.instanceId) ?? -1;
  const ownerLabel = item
    ? `${item.name} · 实例 ${instanceIndex >= 0 ? instanceIndex + 1 : ""}`.trim()
    : "预制件实例";
  return <div className="project-preview-card is-prefab-instance-object">
    <div className="project-preview-card-copy">
      <div className="project-preview-card-title">
        <span className="project-preview-entity-icon is-object" aria-hidden="true"><Boxes size={14} /></span>
        <strong title={selection.name}>{selection.name}</strong>
        <span className="project-preview-status is-preview">只读预览</span>
      </div>
      <span className="project-preview-meta">{formatCount(selection.memberCount)} 个结构体 · {ownerLabel}</span>
      <small className="project-preview-info">该对象属于预制件实例并保持只读；下方操作始终作用于整个实例。</small>
    </div>
    <PrefabInstanceWholeActions item={item} instanceId={selection.instanceId} commands={commands} showScope />
  </div>;
}

function SceneSelectionDetail({ model, commands, onNamePrefab, onOpenObjectMenu }: {
  model: ProjectPreviewModel;
  commands?: ProjectPreviewCommands;
  onNamePrefab(item: ObjectPreviewItem): void;
  onOpenObjectMenu(item: ObjectPreviewItem, button: HTMLButtonElement): void;
}) {
  const selection = commands?.selection;
  const selectedObject = selection ? selectedWholeObjectPreview(model, selection) : undefined;
  const selectedObjectCount = selection?.selectedObjectIds?.length ?? 0;
  const selectedInstanceIds = selection?.selectedPrefabInstanceIds ?? [];
  const selectedPrefabObject = selection?.selectedPrefabInstanceObject;

  if (selectedPrefabObject) {
    const item = model.prefabs.find((prefab) => prefab.instanceIds?.includes(selectedPrefabObject.instanceId));
    return <div className="project-scene-detail-content">
      <PrefabInstanceObjectDetail selection={selectedPrefabObject} item={item} commands={commands} />
    </div>;
  }

  if (selectedObject) {
    const item = selectedObject;
    return <div className="project-scene-detail-content">
      <ul className="project-preview-list">
        <ObjectCard
          item={item}
          commands={commands}
          onNamePrefab={onNamePrefab}
          onOpenMenu={onOpenObjectMenu}
        />
      </ul>
    </div>;
  }

  if (selectedObjectCount === 0 && selectedInstanceIds.length === 1) {
    const instanceId = selectedInstanceIds[0];
    const item = model.prefabs.find((prefab) => prefab.instanceIds?.includes(instanceId));
    return <div className="project-scene-detail-content">
      <PrefabInstanceDetail item={item} instanceId={instanceId} commands={commands} />
    </div>;
  }

  let message = "在画布或场景结构中选择一个对象，查看整体变换与预制件操作。";
  if (selection?.partialObjectCount) message = "当前只选中了对象的一部分；选择对象名称可查看完整详情。";
  else if ((selectedObjectCount + selectedInstanceIds.length) > 1) message = "当前选择包含多个对象或实例；单选后显示详细操作。";
  else if ((selection?.prefabInstanceCount ?? 0) > 0) message = "当前选中了预制件实例的一部分；请选择实例内对象或整个实例进行预览。";
  else if (selection?.looseStructureCount) message = "当前选择为游离结构体，可在上方创建对象或预制件。";

  return <div className="project-scene-detail-empty" role="status">
    <Boxes size={22} aria-hidden="true" />
    <p>{message}</p>
  </div>;
}

export interface ProjectPreviewsProps {
  readonly model: ProjectPreviewModel;
  readonly commands?: ProjectPreviewCommands;
  readonly activePrefabPlacementId?: string;
  readonly mapStructure?: CurrentMapStructureModel;
  readonly icons?: IconLibrary | null;
  readonly busy?: boolean;
  readonly editing?: boolean;
  readonly activeTool?: EditTool;
  readonly placement?: ReactNode;
  readonly onOpenDialog?: () => void;
  readonly onSelectMapEntity?: (target: CurrentMapStructureSelectionTarget) => void;
}

export function ProjectPreviews({
  model,
  commands,
  activePrefabPlacementId,
  mapStructure = EMPTY_CURRENT_MAP_STRUCTURE,
  icons = null,
  busy = false,
  editing = false,
  activeTool,
  placement,
  onOpenDialog = () => undefined,
  onSelectMapEntity,
}: ProjectPreviewsProps) {
  const placementAvailable = placement !== null && placement !== undefined;
  const [tab, setTab] = useState<PreviewTab>(() => (
    // 中文：初始标签跟随当前工具：放置工具下直接进入物件目录。
    editing && activeTool === "place" && placementAvailable ? "placement" : "scene"
  ));
  const [query, setQuery] = useState("");
  const [naming, setNaming] = useState<NamingState | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const normalizedQuery = query.trim();
  const visiblePrefabs = useMemo(() => model.prefabs.filter((item) => matchesQuery(item, normalizedQuery)), [model.prefabs, normalizedQuery]);
  const selection = commands?.selection;
  const selectionHasPartialObject = (selection?.partialObjectCount ?? 0) > 0;
  const selectionHasPrefabInstance = (selection?.prefabInstanceCount ?? 0) > 0;
  const canCreateObject = Boolean(selection
    && selection.looseStructureCount > 0
    && selection.objectCount === 0
    && !selectionHasPartialObject
    && !selectionHasPrefabInstance);
  const canCreatePrefab = Boolean(selection
    && (selection.objectCount > 0 || selection.looseStructureCount > 0)
    && !selectionHasPartialObject
    && !selectionHasPrefabInstance);
  const sceneEntityCount = mapStructure.groups.reduce((total, group) => {
    const count = Number.parseInt(group.detail ?? "0", 10);
    return total + (Number.isFinite(count) ? count : 0);
  }, 0);

  useEffect(() => {
    if (!editing || !activeTool) return;
    setTab(activeTool === "place" && placementAvailable ? "placement" : "scene");
  }, [activeTool, editing, placementAvailable]);

  const objectMenuItems = (item: ObjectPreviewItem): TreeMenuItem[] => commands ? [
    { id: "translate", label: "向 X 轴移动 1 格", icon: <MoveRight size={14} />, disabled: commands.disabled || objectTransformUnavailable(item, "translate"), run: () => commands.onTransformObject(item.id, "translate") },
    { id: "rotate", label: "绕 Y 轴旋转 90°", icon: <RotateCw size={14} />, disabled: commands.disabled || objectTransformUnavailable(item, "rotate"), run: () => commands.onTransformObject(item.id, "rotate") },
    { id: "scale", label: "整体放大 2 倍", icon: <Scaling size={14} />, disabled: commands.disabled || objectTransformUnavailable(item, "scale"), run: () => commands.onTransformObject(item.id, "scale") },
    { id: "copy", label: "复制对象", icon: <Copy size={14} />, separated: true, disabled: commands.disabled || !commands.onCopyObject, run: () => commands.onCopyObject?.(item.id) },
    { id: "replace", label: "转换为预制件实例", icon: <PackagePlus size={14} />, disabled: commands.disabled || !commands.onReplaceObjectWithPrefab, run: () => commands.onReplaceObjectWithPrefab?.(item.id) },
    { id: "unpack", label: "解散对象并保留结构体", icon: <Ungroup size={14} />, disabled: commands.disabled, run: () => commands.onUnpackObject(item.id) },
    { id: "delete", label: "删除对象及其结构体", icon: <Trash2 size={14} />, danger: true, separated: true, disabled: commands.disabled || !commands.onDeleteObject, run: () => commands.onDeleteObject?.(item.id) },
  ] : [];

  const prefabMenuItems = (item: PrefabPreviewItem): TreeMenuItem[] => commands ? [
    { id: "edit", label: "独立编辑预制件", icon: <Pencil size={14} />, disabled: commands.disabled || item.status === "broken" || !commands.onEditPrefab, run: () => commands.onEditPrefab?.(item.id) },
    { id: "update", label: "用所选内容更新", icon: <RefreshCw size={14} />, disabled: commands.disabled || !canCreatePrefab || item.status === "broken" || !commands.onUpdatePrefabFromSelection, run: () => commands.onUpdatePrefabFromSelection?.(item.id) },
    { id: "propagate", label: "刷新全部实例", icon: <RefreshCw size={14} />, disabled: commands.disabled || item.status === "broken", run: () => commands.onPropagatePrefab(item.id) },
    { id: "export", label: "导出预制件包（.ugcp）", icon: <Download size={14} />, separated: true, disabled: commands.disabled || item.status === "broken" || !commands.onExportPrefabDefinition, run: () => commands.onExportPrefabDefinition?.(item.id) },
    { id: "delete", label: "删除预制件", icon: <Trash2 size={14} />, danger: true, separated: true, disabled: commands.disabled, run: () => commands.onDeletePrefab(item.id) },
  ] : [];

  return <section className="workspace-section project-previews" aria-label="世界编辑器">
    <div className="workspace-section-head project-preview-section-head">
      <h3>世界编辑器</h3>
      <span>{formatCount(sceneEntityCount + model.prefabs.length)}</span>
    </div>
    {model.readOnlyReason ? <p className="project-preview-read-only" role="status">只读：{model.readOnlyReason}</p> : null}
    <div className="project-preview-toolbar">
      <div className={`project-preview-tabs${placementAvailable ? " has-placement" : ""}`} role="tablist" aria-label="世界编辑器视图">
        <button type="button" role="tab" aria-selected={tab === "scene"} className={tab === "scene" ? "is-active" : ""} onClick={() => setTab("scene")}><Boxes size={13} aria-hidden="true" />场景结构 <span>{formatCount(sceneEntityCount)}</span></button>
        <button type="button" role="tab" aria-selected={tab === "prefabs"} className={tab === "prefabs" ? "is-active" : ""} onClick={() => setTab("prefabs")}><Package size={13} aria-hidden="true" />预制件库 <span>{formatCount(model.prefabs.length)}</span></button>
        {placementAvailable ? <button type="button" role="tab" aria-selected={tab === "placement"} className={tab === "placement" ? "is-active" : ""} onClick={() => setTab("placement")}><Box size={13} aria-hidden="true" />放置物件</button> : null}
      </div>
    </div>

    {tab !== "placement" ? <div className="project-preview-create-row">
      <span className={(selection?.actorCount || selection?.prefabInstanceCount) ? "has-selection" : ""}><Boxes size={16} aria-hidden="true" /><strong>{selection ? selectionSummary(selection) : "未选择对象或结构体"}</strong></span>
      {commands ? <>
        <button className="primary-command" type="button" disabled={commands.disabled || !canCreateObject} onClick={() => setNaming({ kind: "object" })}><Box size={14} aria-hidden="true" />创建对象</button>
        <button className="secondary-command" type="button" disabled={commands.disabled || !canCreatePrefab} onClick={() => setNaming({ kind: "selection-prefab" })}><PackagePlus size={14} aria-hidden="true" />创建预制件</button>
      </> : null}
    </div> : null}

    {tab === "scene" ? <div className="project-scene-view" role="tabpanel" aria-label="场景结构">
      <CurrentMapStructure
        model={mapStructure}
        icons={icons}
        busy={busy}
        onOpenDialog={onOpenDialog}
        embedded
        showReadOnly={false}
        selectedActorIds={selection?.selectedActorIds}
        selectedObjectIds={selection?.selectedObjectIds}
        selectedPrefabInstanceIds={selection?.selectedPrefabInstanceIds}
        selectedPrefabInstanceObjectKey={selection?.selectedPrefabInstanceObject?.key}
        onSelect={onSelectMapEntity}
      />
    </div> : tab === "prefabs" ? <div className="project-prefab-view" role="tabpanel" aria-label="预制件库">
      <div className="project-prefab-toolbar">
        <label className="project-preview-search">
          <Search size={13} aria-hidden="true" />
          <input type="search" value={query} placeholder="搜索预制件" aria-label="搜索预制件" onChange={(event) => setQuery(event.target.value)} />
        </label>
        {commands?.onImportUgcp ? <label className={`icon-button project-preview-import-button${commands.disabled ? " is-disabled" : ""}`} title="导入预制件包">
          <Upload size={14} aria-hidden="true" />
          <input
            className="project-preview-file-input"
            type="file"
            accept=".ugcp"
            aria-label="导入 UGCP 预制件包"
            disabled={commands.disabled}
            onChange={(event) => {
              const file = event.currentTarget.files?.item(0);
              if (!file) return;
              event.currentTarget.value = "";
              if (!/\.ugcp$/i.test(file.name)) return;
              commands.onImportUgcp?.(file);
            }}
          />
        </label> : null}
      </div>
      <div className="project-preview-scroll">
        {model.state === "loading"
          ? <p className="tree-hint" role="status">正在加载预制件库...</p>
          : model.state === "error"
            ? <p className="tree-hint" role="alert">{model.error || "预制件库加载失败，可重新打开项目或查看恢复诊断。"}</p>
            : visiblePrefabs.length === 0
              ? <EmptyPrefabCollection filtered={normalizedQuery.length > 0} />
              : <ul className="project-preview-list">{visiblePrefabs.map((item) => <PrefabCard
                key={item.id}
                item={item}
                commands={commands}
                placementActive={activePrefabPlacementId === item.id}
                onOpenMenu={(prefab, button) => setMenu(openMenuAtButton("prefab", prefab, button))}
              />)}</ul>}
      </div>
    </div> : <div className="project-placement-view" role="tabpanel" aria-label="放置物件">{placement}</div>}

    {menu ? <TreeContextMenu
      x={menu.x}
      y={menu.y}
      ariaLabel={menu.kind === "object" ? `对象操作：${menu.item.name}` : `预制件操作：${menu.item.name}`}
      items={menu.kind === "object" ? objectMenuItems(menu.item) : prefabMenuItems(menu.item)}
      returnFocusTo={menu.returnFocusTo}
      onClose={() => setMenu(null)}
    /> : null}

    {naming?.kind === "object" && commands ? <NameDialog
      title="创建对象"
      label="对象名称"
      initialValue={`对象 ${model.objects.length + 1}`}
      confirmLabel="创建对象"
      busy={commands.disabled}
      hint={`将组合当前选择的 ${commands.selection.looseStructureCount} 个游离结构体。`}
      validate={entityNameError}
      onSubmit={(name) => { setNaming(null); commands.onCreateObject(name); }}
      onClose={() => setNaming(null)}
    /> : null}

    {naming?.kind === "selection-prefab" && commands ? <NameDialog
      title="创建预制件"
      label="预制件名称"
      initialValue={`预制件 ${model.prefabs.length + 1}`}
      confirmLabel="创建预制件"
      busy={commands.disabled}
      hint={`保留 ${commands.selection.objectCount} 个对象与 ${commands.selection.looseStructureCount} 个游离结构体的内部层级。`}
      validate={entityNameError}
      onSubmit={(name) => { setNaming(null); commands.onCreatePrefabFromSelection(name); }}
      onClose={() => setNaming(null)}
    /> : null}

    {naming?.kind === "object-prefab" && commands ? <NameDialog
      title="保存为预制件"
      label="预制件名称"
      initialValue={naming.initialValue}
      confirmLabel="保存预制件"
      busy={commands.disabled}
      hint="原对象会保留，可随后放置任意数量的实例。"
      validate={entityNameError}
      onSubmit={(name) => { const objectId = naming.objectId; setNaming(null); commands.onCreatePrefab(objectId, name); }}
      onClose={() => setNaming(null)}
    /> : null}
  </section>;
}
