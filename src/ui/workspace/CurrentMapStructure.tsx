// 中文：当前地图结构树：结构体/对象/预制件实例分组，展开状态随项目持久化。
import { useState } from "react";
import {
  Boxes,
  ChevronDown,
  ChevronRight,
  Component,
  Cuboid,
  ListTree,
  Package,
  PackageOpen,
  Rows3,
  Save,
  TriangleAlert,
  Ungroup,
} from "lucide-react";
import type { IconLibrary } from "../../api/loadIconLibrary";
import { useWorkspaceStore } from "../../state/workspaceStore";
import type {
  CurrentMapStructureModel,
  CurrentMapStructureNode,
  CurrentMapStructureSelectionTarget,
} from "./currentMapStructureModel";
import { prefabInstanceObjectSelectionKey } from "./currentMapStructureModel";

const EMPTY_EXPANSION: Readonly<Record<string, boolean>> = Object.freeze({});
const STRUCTURE_INDENT = 13;

function structureIcon(node: CurrentMapStructureNode) {
  switch (node.kind) {
    case "group":
      if (node.key === "group:structures") return <Ungroup size={14} />;
      if (node.key === "group:objects") return <ListTree size={14} />;
      return <PackageOpen size={14} />;
    case "actor-collection": return <Ungroup size={14} />;
    case "actor-type": return <Component size={14} />;
    case "actor-page": return <Rows3 size={13} />;
    case "actor": return <Cuboid size={13} />;
    case "object": return <Boxes size={14} />;
    case "prefab-instance": return <Package size={14} />;
    case "missing": return <TriangleAlert size={14} />;
    default: return <Cuboid size={13} />;
  }
}

function structureIconVariant(node: CurrentMapStructureNode): string {
  if (node.key === "group:structures") return " is-group-structures";
  if (node.key === "group:objects") return " is-group-objects";
  if (node.key === "group:prefab-instances") return " is-group-prefabs";
  return "";
}

function ActorTypeIcon({ url }: { url: string | undefined }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (url === undefined || failedUrl === url) return <Component size={14} />;
  return <img
    className="map-structure-item-icon"
    src={url}
    alt=""
    loading="lazy"
    decoding="async"
    draggable={false}
    onError={() => setFailedUrl(url)}
  />;
}

function StructureNodeIcon({ node, icons }: {
  node: CurrentMapStructureNode;
  icons: IconLibrary | null;
}) {
  const itemIconUrl = node.kind === "actor-type" && node.itemId !== undefined
    ? icons?.urlById.get(node.itemId)
    : undefined;
  return <span
    className={`map-structure-icon is-${node.kind}${structureIconVariant(node)}`}
    aria-hidden="true"
  >
    {node.kind === "actor-type" ? <ActorTypeIcon url={itemIconUrl} /> : structureIcon(node)}
  </span>;
}

interface StructureSelectionSets {
  readonly actors: ReadonlySet<string>;
  readonly objects: ReadonlySet<string>;
  readonly prefabInstances: ReadonlySet<string>;
  readonly prefabInstanceObjects: ReadonlySet<string>;
}

function selectionIsActive(
  target: CurrentMapStructureSelectionTarget | undefined,
  selection: StructureSelectionSets,
): boolean {
  if (!target) return false;
  if (target.kind === "actor") return selection.actors.has(target.id);
  if (target.kind === "object") return selection.objects.has(target.id);
  if (target.kind === "prefab-instance") return selection.prefabInstances.has(target.id);
  return selection.prefabInstanceObjects.has(prefabInstanceObjectSelectionKey(target.instanceId, target.objectId));
}

function StructureBranch({
  node,
  depth,
  expansion,
  selection,
  icons,
  onToggle,
  onSelect,
}: {
  node: CurrentMapStructureNode;
  depth: number;
  expansion: Readonly<Record<string, boolean>>;
  selection: StructureSelectionSets;
  icons: IconLibrary | null;
  onToggle(nodeKey: string, expanded: boolean): void;
  onSelect?(target: CurrentMapStructureSelectionTarget): void;
}) {
  const expandable = node.children !== undefined || node.lazyChildren !== undefined;
  const expanded = expandable && (expansion[node.key] ?? node.defaultExpanded ?? false);
  const children = expanded ? node.children ?? node.lazyChildren?.() ?? [] : [];
  const selectable = node.selection !== undefined && onSelect !== undefined;
  const selected = selectionIsActive(node.selection, selection);
  const content = <>
    <StructureNodeIcon node={node} icons={icons} />
    <span className="map-structure-label">{node.label}</span>
    {node.detail ? <span className="map-structure-detail">{node.detail}</span> : null}
  </>;
  return <li
    className={`map-structure-item is-${node.kind}`}
    role="treeitem"
    aria-expanded={expandable ? expanded : undefined}
    aria-selected={selectable ? selected : undefined}
  >
    {expandable && selectable
      ? <div
        className={`map-structure-row map-structure-row--split${selected ? " is-selected" : ""}`}
        style={{ paddingLeft: 8 + depth * STRUCTURE_INDENT }}
        title={node.title ?? node.label}
      >
        <button
          className="map-structure-disclosure"
          type="button"
          title={expanded ? `折叠${node.label}` : `展开${node.label}`}
          aria-label={expanded ? `折叠${node.label}` : `展开${node.label}`}
          aria-expanded={expanded}
          onClick={() => onToggle(node.key, !expanded)}
        >{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</button>
        <button
          className="map-structure-entity"
          type="button"
          aria-pressed={selected}
          onClick={() => node.selection && onSelect?.(node.selection)}
        >{content}</button>
      </div>
      : expandable
        ? <button
        className="map-structure-row"
        type="button"
        aria-expanded={expanded}
        style={{ paddingLeft: 10 + depth * STRUCTURE_INDENT }}
        title={node.title ?? node.label}
        onClick={() => onToggle(node.key, !expanded)}
      >
        <span className="map-structure-twisty" aria-hidden="true">{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
        {content}
      </button>
        : selectable
          ? <button
            className={`map-structure-row map-structure-row--leaf is-selectable${selected ? " is-selected" : ""}`}
            type="button"
            aria-pressed={selected}
            style={{ paddingLeft: 10 + depth * STRUCTURE_INDENT }}
            title={node.title ?? node.label}
            onClick={() => node.selection && onSelect?.(node.selection)}
          >
            <span className="map-structure-twisty" aria-hidden="true" />
            {content}
          </button>
          : <div
            className="map-structure-row map-structure-row--leaf"
            style={{ paddingLeft: 10 + depth * STRUCTURE_INDENT }}
            title={node.title ?? node.label}
          >
            <span className="map-structure-twisty" aria-hidden="true" />
            {content}
          </div>}
    {expanded ? <ul className="map-structure-group" role="group">
      {children.length
        ? children.map((child) => <StructureBranch
          key={child.key}
          node={child}
          depth={depth + 1}
          expansion={expansion}
          selection={selection}
          icons={icons}
          onToggle={onToggle}
          onSelect={onSelect}
        />)
        : <li className="map-structure-empty" style={{ paddingLeft: 24 + depth * STRUCTURE_INDENT }}>
          {node.emptyLabel ?? "该分组为空。"}
        </li>}
    </ul> : null}
  </li>;
}

export function CurrentMapStructure({
  model,
  busy,
  onOpenDialog,
  embedded = false,
  showReadOnly = true,
  selectedActorIds = [],
  selectedObjectIds = [],
  selectedPrefabInstanceIds = [],
  selectedPrefabInstanceObjectKey,
  icons = null,
  onSelect,
}: {
  model: CurrentMapStructureModel;
  busy: boolean;
  onOpenDialog(): void;
  embedded?: boolean;
  showReadOnly?: boolean;
  selectedActorIds?: readonly string[];
  selectedObjectIds?: readonly string[];
  selectedPrefabInstanceIds?: readonly string[];
  selectedPrefabInstanceObjectKey?: string;
  icons?: IconLibrary | null;
  onSelect?(target: CurrentMapStructureSelectionTarget): void;
}) {
  const expansion = useWorkspaceStore((state) => model.projectKey
    // 中文：展开状态按 projectKey 存在工作区 store 中，切回项目可恢复。
    ? state.structureExpansion[model.projectKey] ?? EMPTY_EXPANSION
    : EMPTY_EXPANSION);
  const setExpanded = useWorkspaceStore((state) => state.setStructureExpanded);
  const onToggle = (nodeKey: string, expanded: boolean) => {
    if (model.projectKey) setExpanded(model.projectKey, nodeKey, expanded);
  };
  const selection: StructureSelectionSets = {
    actors: new Set(selectedActorIds),
    objects: new Set(selectedObjectIds),
    prefabInstances: new Set(selectedPrefabInstanceIds),
    prefabInstanceObjects: new Set(selectedPrefabInstanceObjectKey ? [selectedPrefabInstanceObjectKey] : []),
  };

  const body = !model.projectKey
    ? <div className="workspace-empty current-map-structure-empty">
      <p>尚未打开地图。打开 .cugc 项目，或从 .data 创建项目后，这里会显示游离结构体、对象与预制件实例。</p>
      <div><button className="secondary-command" type="button" disabled={busy} onClick={onOpenDialog}>打开项目</button></div>
    </div>
    : <>
      {showReadOnly && model.readOnlyReason ? <p className="map-structure-read-only" role="status">只读：{model.readOnlyReason}</p> : null}
      <div className="map-structure-scroll">
        <ul className="map-structure-group" role="tree" aria-label={`${model.mapName ?? "当前地图"}的结构`}>
          {model.groups.map((group) => <StructureBranch
            key={group.key}
            node={group}
            depth={0}
            expansion={expansion}
            selection={selection}
            icons={icons}
            onToggle={onToggle}
            onSelect={onSelect}
          />)}
        </ul>
      </div>
    </>;

  if (embedded) {
    return <div className="current-map-structure current-map-structure--embedded" aria-label="当前地图结构">{body}</div>;
  }

  return <section className="workspace-section current-map-structure" aria-label="当前地图结构">
    <div className="workspace-section-head current-map-structure-head">
      <h3>地图结构</h3>
      {model.projectKey ? <div className="current-map-structure-actions">
        <span className="map-structure-persisted" title="分组展开与折叠状态会按项目自动保存">
          <Save size={12} aria-hidden="true" />分组状态
        </span>
      </div> : null}
    </div>
    {body}
  </section>;
}
