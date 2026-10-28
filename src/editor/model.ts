/**
 * The editable map: what the file says, plus what the user has done to it.
 *
 * The source actors are never mutated. Every change is an entry in one of two
 * small maps -- an override keyed by source index, or a brand new actor keyed
 * by a negative counter -- so a session over a ninety-thousand-actor map costs
 * memory proportional to the edits, the renderer only has to redraw the
 * overlay, and a save can copy every untouched record byte for byte.
 *
 * Undo is a list of before/after snapshots per touched actor rather than a
 * command per operation type. Placing, erasing, painting, moving and rotating
 * all reduce to "these ids used to be this and are now that", which is one
 * inverse to get right instead of five.
 *
 * This module is deliberately free of React and three.js: it is the part worth
 * testing directly.
 */

// 中文：可编辑地图模型——源数据加编辑覆盖层，以及事务、历史与渲染增量。
import { readActorHeader, readActorRecord, UGCA_HEADER_SIZE, UGCA_RECORD_STRIDE } from "../data/ActorRecordReader";
import type { ActorEditSpec, EditPlan, ItemParamTable, MapHeaderPatch } from "../data/compileInWorker";
import type { ActorCustomParams, MapLinks } from "../api/contracts";
import type { MapGrid } from "../data/mapGrid";
import { MAP_HEIGHT_CELLS, MAP_SIZE_CELLS } from "../data/mapGrid";
import type { PlaceBrushPolicy } from "./brush";
import {
  fromMapLinks,
  linkMembers,
  linkOf,
  pairPartnersOf,
  toMapLinks,
  unlinked,
  withGroup,
  withoutActors,
  type EditorLink,
} from "./links";
import type { StampLink } from "./stamp";
import { ChunkedCellIndex } from "./chunkedCellIndex";
import {
  ByteBudgetHistory,
  PackedEditCommand,
  packedEditCommandByteSize,
  packedCommandFixedByteSize,
  packedSnapshotByteSize,
  type EditCommandInput,
  type HistoryLimits,
  type HistoryStateToken,
} from "./packedHistory";
import {
  actorRenderChange,
  makeRenderDelta,
  mergeEditDeltas,
  type EditDelta,
  type RenderDeltaChanges,
  type RevisionVector,
} from "./editDelta";
import {
  boxContains,
  boxVolume,
  clampCell,
  cellKey,
  cellsEqual,
  forEachCell,
  onBoxShell,
  withinGrid,
  type Cell,
  type CellBox,
} from "./cells";
import {
  actorCell,
  actorLocation,
  actorEditSpec,
  actorFromRecord,
  actorSpec,
  actorsEqual,
  clampToGrid,
  colorsEqual,
  flipTransformInCells,
  HORIZONTALLY_MIRRORABLE_SLOPE_ITEM_ID,
  MOSA_SETTINGS_ITEM_ID,
  mirrorSlopeHorizontalTransform,
  normalizeTransform,
  paramsEqual,
  placedTransform,
  offsetTransform,
  rotateTransform,
  scaleTransformAbout,
  spinTransform,
  transformForMode,
  transformPivot,
  transformsEqual,
  translateTransform,
  type EditorActor,
  type EditorTransform,
  type NewActor,
  type PersistentTransformMode,
  type TransformAxis,
} from "./actors";
import type { Quaternion, Vector3 } from "./transform";
import { linearRgb } from "./linearColor";
import {
  cloneRegionSelection,
  regionSelectionsEqual,
  type RegionSelection,
} from "./regionSelection";

const MAX_MAP_FOOTPRINT = Math.max(...Object.values(MAP_SIZE_CELLS));
const CELL_INDEX_GRID: MapGrid = {
  x: MAX_MAP_FOOTPRINT,
  y: MAX_MAP_FOOTPRINT,
  z: MAP_HEIGHT_CELLS,
};

interface FreeCellBucket {
  readonly cell: Cell;
  readonly ids: Set<number>;
}

// 中文：历史时间线的一行。
export interface EditorHistoryTimelineEntry {
  /** State cursor represented by this row; zero is the oldest retained state. */
  readonly cursor: number;
  readonly kind: "origin" | "command" | "project";
  readonly label: string;
  readonly byteSize: number;
  readonly actorChangeCount: number;
  readonly selectionChanged: boolean;
  readonly linksChanged: boolean;
}

/** A collision-free numeric key for every cell the editor can build in. */
function indexedCellKey(cell: Cell): number | null {
  if (!cell.every(Number.isSafeInteger)
    || cell[0] < 0 || cell[0] >= CELL_INDEX_GRID.x
    || cell[1] < 0 || cell[1] >= CELL_INDEX_GRID.y
    || cell[2] < 0 || cell[2] >= CELL_INDEX_GRID.z) return null;
  return (cell[2] * CELL_INDEX_GRID.y + cell[1]) * CELL_INDEX_GRID.x + cell[0];
}

let nextEditSessionId = 1;

/** Positive actor IDs the file's relationship maps actually need resolved. */
function referencedActorIds(links: MapLinks): Set<number> {
  const ids = new Set<number>();
  const add = (actorId: number): void => {
    if (actorId > 0) ids.add(actorId);
  };
  for (const [main, partner] of links.pairs) {
    add(main);
    add(partner);
  }
  for (const group of links.groups) {
    add(group.main);
    for (const child of group.children) add(child);
  }
  return ids;
}

/** Lazily decoded view of the compiled scene's actors. */
// 中文：编译源 actor 的只读缓存与索引。
export class SourceActors {
  private readonly cache = new Map<number, EditorActor>();
  readonly count: number;
  /**
   * Each record's parameters past the dye, by index.
   *
   * From the manifest rather than the `UGCA/3` buffer, which has room for the
   * dye and nothing else. Sparse: only the actors of the 16 items that expose a
   * custom property are in here at all.
   */
  private readonly customParams: Map<number, number[]>;

  constructor(private readonly buffer: ArrayBuffer, customParams: readonly ActorCustomParams[] = []) {
    this.count = readActorHeader(buffer).count;
    this.customParams = new Map(customParams.map((entry) => [entry.index, entry.values]));
  }

  at(index: number): EditorActor {
    const cached = this.cache.get(index);
    if (cached) return cached;
    const actor = actorFromRecord(readActorRecord(this.buffer, index), this.customParams.get(index));
    this.cache.set(index, actor);
    return actor;
  }

  /**
   * Where every source actor sits: the grid-aligned ones by cell, the rest as
   * id/cell pairs -- plus the `Ord` each one carries.
   *
   * Read straight out of the artifact rather than through `at`, because this
   * runs over every actor in the map and only needs three fields of each. Only
   * mode 1 records are indexed by cell: a freely placed actor is somewhere
   * inside a cell rather than filling it, and claiming the cell for it would
   * block placements that are perfectly legal. Their rounded cells seed a
   * multi-owner lookup without decoding every free actor on the main thread.
   *
   * `byActorId` resolves only the IDs named by the file's relationship maps;
   * retaining every positive `Ord` costs a large `Map` on million-actor files
   * even though unlinked actors are never looked up by it. `maxActorId` still
   * sees every record so fresh IDs start above IDs unrelated to a link.
   */
  index(referencedIds: ReadonlySet<number>): {
    cells: ChunkedCellIndex;
    free: Array<{ id: number; cell: Cell }>;
    byActorId: Map<number, number>;
    maxActorId: number;
    mosaSettingsIds: number[];
  } {
    const view = new DataView(this.buffer);
    const cells = new ChunkedCellIndex(CELL_INDEX_GRID);
    const free: Array<{ id: number; cell: Cell }> = [];
    const byActorId = new Map<number, number>();
    // Removing an ID on its first match both preserves first-wins semantics
    // for malformed duplicate Ords and avoids hashing it again on later rows.
    const unresolvedIds = new Set(referencedIds);
    let maxActorId = 0;
    const mosaSettingsIds: number[] = [];
    for (let record = 0; record < this.count; record += 1) {
      const offset = UGCA_HEADER_SIZE + record * UGCA_RECORD_STRIDE;
      const actorId = view.getInt32(offset, true);
      const itemId = view.getUint16(offset + 4, true);
      if (actorId > 0) {
        if (unresolvedIds.size > 0 && unresolvedIds.has(actorId)) {
          byActorId.set(actorId, record);
          unresolvedIds.delete(actorId);
        }
        if (actorId > maxActorId) maxActorId = actorId;
      }
      const x = view.getFloat32(offset + 8, true);
      const y = view.getFloat32(offset + 12, true);
      const z = view.getFloat32(offset + 16, true);
      const transformMode = view.getUint8(offset + 6);
      if (itemId === MOSA_SETTINGS_ITEM_ID) {
        mosaSettingsIds.push(record);
        continue;
      }
      // Compact origins are exact half-cell coordinates. Free transforms use
      // the same IEEE-754 operation order as sceneToUeLocation + actorCell so
      // a location exactly on a rounding boundary stays in the same bucket.
      const cell: Cell = transformMode === 1
        ? [Math.round(-x - 0.5), Math.round(-z - 0.5), Math.round(y)]
        : [
            Math.round((-x / 0.01 - 50) / 100),
            Math.round((-z / 0.01 - 50) / 100),
            Math.round((y / 0.01) / 100),
          ];
      if (transformMode === 1 && cells.contains(cell)) cells.set(cell, record);
      else free.push({ id: record, cell });
    }
    return { cells, free, byActorId, maxActorId, mosaSettingsIds };
  }
}

/** `undefined` means "no entry at all", i.e. pristine source or not yet created. */
type Entry = EditorActor | null | undefined;

interface Snapshot {
  id: number;
  before: Entry;
  after: Entry;
}

/** A run of transactions being collected into one entry in the undo stack. */
interface OpenGroup {
  label: string;
  changes: Map<number, Snapshot>;
  /** Packed snapshot bytes accumulated without re-walking the whole gesture. */
  changeBytes: number;
  undoable: boolean;
  selectionBefore: number[];
  regionBefore: RegionSelection | null;
  linksBefore: EditorLink[];
  actorContentBefore: number;
}

/** The handle a transaction body uses; every write through it is undoable. */
// 中文：事务内可写的模型视图。
export interface EditDraft {
  get(id: number): EditorActor | null;
  set(id: number, actor: EditorActor | null | undefined): void;
  create(actor: Omit<EditorActor, "id">): number;
  /** The link set as it stands inside this transaction. */
  links(): readonly EditorLink[];
  /** Replace the link set. Pass a new array; identity is what marks it changed. */
  link(next: EditorLink[]): void;
  /** A fresh `Ord` for an actor that is about to take part in a link. */
  allocateActorId(): number;
  /** Replace the selection as part of this same undoable transaction. */
  select(ids: readonly number[]): void;
}

// 中文：新增/删除/修改/总数统计。
export interface EditCounts {
  added: number;
  removed: number;
  modified: number;
  /** Actors the saved file would hold. */
  total: number;
}

// 中文：可跨编辑器与项目历史的状态迁移。
export interface EditorPersistentHistoryTransition {
  readonly label: string;
  readonly beforeStateToken: HistoryStateToken;
  readonly afterStateToken: HistoryStateToken;
  readonly beforeContentRevision: string;
  readonly afterContentRevision: string;
  readonly applied: boolean;
}

// 中文：一次放置请求。
export interface PlacementRequest {
  cell: Cell;
  itemId: number;
  rotationIndex: number;
  /** The persistence format selected by the placed item's native actor class. */
  transformMode?: PersistentTransformMode;
  color: [number, number, number] | null;
  /** The item's custom-property values; its defaults unless the caller knows better. */
  params?: readonly number[];
}

/**
 * One actor projected from the authoring domain into the flat editor view.
 *
 * `stableKey` is the identity used across reconciliations. `ownerId` lets the
 * caller find every projected actor belonging to one Object/Prefab instance;
 * neither value is persisted by EditorModel.
 */
export interface ProjectedActorInput {
  readonly stableKey: string;
  readonly ownerId: string;
  readonly actor: ProjectedActorSpec;
}

interface ProjectedActorSpec {
  readonly itemId: number;
  readonly actorId: number;
  readonly transform: EditorTransform;
  readonly color: readonly [number, number, number] | null;
  readonly params: readonly number[];
}

/** A projected relationship expressed in stable keys, never editor ids. */
export interface ProjectedLinkInput {
  readonly kind: "pair" | "group";
  readonly mainStableKey: string;
  readonly childStableKeys: readonly string[];
}

/** Both halves of a 功能套件, placed together because half of one is broken. */
export interface PairPlacement {
  main: PlacementRequest;
  partner: PlacementRequest;
}

/** What an actor to place looks like before the model has given it an id. */
export type { NewActor };

/**
 * How a region fill treats the cells it covers.
 *
 * `shell` is what makes a room out of one drag; `gaps` is what makes filling
 * safe over something already built, since it never replaces what it finds.
 */
// 中文：填充模式：实心、壳层、仅空隙。
export type FillMode = "solid" | "shell" | "gaps";

// 中文：区域 actor 的分批游标。
export interface RegionActorCursor {
  readonly strategy: "cells" | "actors";
  /** Fixed work denominator used by EditJobRunner. */
  readonly totalUnits: number;
  /** Consume index work and return only actors whose cells are in the box. */
  take(maxUnits: number): number[];
}

interface ProjectedActorRecord {
  readonly stableKey: string;
  readonly ownerId: string;
  readonly actor: EditorActor;
}

/**
 * Projected ids live outside both source indices and the negative added-id
 * range. They still fit in signed 32-bit containers should a consumer cache
 * one, but projected selections are deliberately never written to history.
 */
const FIRST_PROJECTED_EDITOR_ID = 0x40000000;

function cloneProjectedTransform(transform: EditorTransform): EditorTransform {
  if (transform.mode === 1) {
    return { ...transform, cell: [...transform.cell] };
  }
  if (transform.mode === 2) {
    return {
      ...transform,
      location: [...transform.location],
      scale: [...transform.scale],
      rotation: [...transform.rotation],
    };
  }
  return { ...transform, location: [...transform.location], scale: [...transform.scale] };
}

function cloneProjectedActor(actor: ProjectedActorSpec, id: number): EditorActor {
  return {
    ...actor,
    id,
    transform: cloneProjectedTransform(actor.transform),
    color: actor.color === null ? null : linearRgb(actor.color),
    params: [...actor.params],
  };
}

function projectedActorMatchesInput(actor: EditorActor, input: ProjectedActorSpec): boolean {
  return actor.itemId === input.itemId
    && actor.actorId === input.actorId
    && colorsEqual(actor.color, input.color)
    && paramsEqual(actor.params, input.params)
    && transformsEqual(actor.transform, input.transform);
}

function editorLinksEqual(a: readonly EditorLink[], b: readonly EditorLink[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((left, index) => {
    const right = b[index];
    if (!right || left.kind !== right.kind) return false;
    const leftMembers = linkMembers(left);
    const rightMembers = linkMembers(right);
    return leftMembers.length === rightMembers.length
      && leftMembers.every((id, memberIndex) => id === rightMembers[memberIndex]);
  });
}

// 中文：编辑器核心模型：覆盖层、选区、链接、事务与打包历史。
export class EditorModel {
  readonly source: SourceActors;
  /** Distinguishes deltas from models that both happen to start at revision 0. */
  readonly editSessionId = nextEditSessionId++;
  private readonly overrides = new Map<number, EditorActor | null>();
  private readonly added = new Map<number, EditorActor>();
  /** Authoring-domain actors are visible/editable only through reconciliation. */
  private projectedActors = new Map<number, ProjectedActorRecord>();
  private projectedIdByStableKey = new Map<string, number>();
  /** Stable-key tombstones let a temporarily absent projection reclaim its id. */
  private readonly projectedIdTombstones = new Map<string, number>();
  /** Every allocated projected id remains reserved after its actor disappears. */
  private readonly reservedProjectedIds = new Set<number>();
  private projectedLinkList: EditorLink[] = [];
  private nextProjectedId = FIRST_PROJECTED_EDITOR_ID;
  /** O(1) summaries of the normalized source overrides. */
  private removedSourceCount = 0;
  private modifiedSourceCount = 0;
  private readonly occupancy: ChunkedCellIndex;
  /** Ids not represented by the single-owner occupancy index. */
  private readonly freeIds: Set<number>;
  /** Multiple freely placed actors may share one rounded cell. */
  private readonly freeCellIndex = new Map<number, FreeCellBucket>();
  /** Defensive fallback for malformed actors outside every supported map. */
  private readonly unindexedFreeIds = new Set<number>();
  private selected = new Set<number>();
  /** Mutually exclusive with `selected`, and restored by the same history commands. */
  private regionSelectionState: RegionSelection | null = null;
  private readonly history: ByteBudgetHistory<PackedEditCommand>;
  /** Monotonic clock for history topology and traversal availability. */
  private historyVersion = 0;
  /** Set while a gesture is collecting its edits into one undoable step. */
  private group: OpenGroup | null = null;
  private nextId = -1;
  /** Bumped by every mutation, so views can redraw on identity alone. */
  private version = 0;
  /** Monotonic persistent actor/link/header transitions; derived projections never advance it. */
  private persistentSequence = 0;
  private revisionState: RevisionVector = { actors: 0, selection: 0, links: 0, header: 0 };
  private structureVersion = 0;
  private pendingDelta: EditDelta | null = null;
  /**
   * Identity of the persistent content currently shown.
   *
   * Unlike `version`, selection changes do not move this value. Undo and redo
   * restore an earlier identity, which lets a save checkpoint recognise the
   * exact state that reached disk without rebasing the whole editor session.
   */
  private currentActorContentRevision = 0;
  private nextActorContentRevision = 1;
  /** Null means the session is still compared directly with its source file. */
  private savedContentRevision: string | null = null;
  private headerPatch: MapHeaderPatch = {};
  /** What is attached to what, in editor ids. See `editor/links.ts`. */
  private linkList: EditorLink[] = [];
  /**
   * The next unused `Ord`.
   *
   * Seeded above every ID the file already uses rather than filling its gaps:
   * the maps address actors by this number, so reusing one a deleted actor had
   * would silently re-point a link at whatever takes its place. The game's own
   * IDs are sparse anyway -- 1,355 of them spread over 1..89,557.
   */
  private nextActorId = 1;
  /** Links the source file named against actors it does not contain. */
  readonly droppedLinkCount: number;
  /** Cooked ItemIDs whose leading three parameters are player dye. */
  private readonly paintableItemIds: ReadonlySet<number> | null;
  /** Native persistence mode selected when the game saves each ItemID. */
  private readonly transformModes: ReadonlyMap<number, PersistentTransformMode> | null;
  /** Source indices of native settings records, found during the existing index pass. */
  private readonly sourceMosaSettingsIds: readonly number[];

  constructor(
    actorBuffer: ArrayBuffer,
    private grid: MapGrid,
    links: MapLinks = { pairs: [], groups: [] },
    customParams: readonly ActorCustomParams[] = [],
    paintableItemIds: readonly number[] | null = null,
    transformModes: ReadonlyMap<number, PersistentTransformMode> | null = null,
    historyLimits: Partial<HistoryLimits> = {},
  ) {
    this.source = new SourceActors(actorBuffer, customParams);
    this.history = new ByteBudgetHistory(historyLimits);
    this.paintableItemIds = paintableItemIds === null ? null : new Set(paintableItemIds);
    this.transformModes = transformModes;
    const index = this.source.index(referencedActorIds(links));
    this.sourceMosaSettingsIds = index.mosaSettingsIds;
    this.occupancy = index.cells;
    this.freeIds = new Set();
    for (const entry of index.free) this.addFreeCell(entry.id, entry.cell);
    this.nextActorId = index.maxActorId + 1;
    const resolved = fromMapLinks(links, (actorId) => index.byActorId.get(actorId));
    this.linkList = resolved.links;
    this.droppedLinkCount = resolved.dropped;
  }

  get revision(): number { return this.version; }
  get revisions(): RevisionVector { return { ...this.revisionState }; }
  get revisionVector(): RevisionVector { return this.revisions; }
  get actorRevision(): number { return this.revisionState.actors; }
  /** Outliner identities change on insert/delete/type/Ord edits, not on movement or paint. */
  get structureRevision(): number { return this.structureVersion; }
  get actorsRevision(): number { return this.revisionState.actors; }
  get selectionRevision(): number { return this.revisionState.selection; }
  get linksRevision(): number { return this.revisionState.links; }
  get headerRevision(): number { return this.revisionState.header; }
  private contentRevisionFor(actorContentRevision: number): string {
    const header = this.headerPatch;
    return `${actorContentRevision}:${JSON.stringify([
      header.gameMode ?? null,
      header.mapName ?? null,
      header.mapSize ?? null,
      header.skyLevelNameIndex ?? null,
      header.groundNameIndex ?? null,
    ])}`;
  }
  get contentRevision(): string { return this.contentRevisionFor(this.currentActorContentRevision); }
  get selection(): number[] { return [...this.selected]; }
  get selectionSize(): number { return this.selected.size; }
  get regionSelection(): RegionSelection | null {
    return cloneRegionSelection(this.regionSelectionState);
  }
  /** The buildable volume this model clamps into. */
  get bounds(): MapGrid { return this.grid; }
  get canUndo(): boolean { return this.history.canUndo; }
  get canRedo(): boolean { return this.history.canRedo; }
  get undoLabel(): string | null { return this.history.undoTop?.label ?? null; }
  get redoLabel(): string | null { return this.history.redoTop?.label ?? null; }
  get historyBytes(): number { return this.history.totalBytes; }
  get undoHistoryBytes(): number { return this.history.undoBytes; }
  get redoHistoryBytes(): number { return this.history.redoBytes; }
  get historyLimits(): HistoryLimits { return { ...this.history.limits }; }
  get historyRevision(): number { return this.historyVersion; }
  /** Current state within the complete retained undo/redo branch. */
  get historyCursor(): number { return this.history.cursor; }
  /** Stable identity of that state; unlike the cursor it survives head eviction. */
  get historyStateToken(): HistoryStateToken { return this.history.stateToken; }
  /** Current presentation cursor for an opaque retained history state. */
  historyCursorForState(token: HistoryStateToken): number | null {
    return this.history.cursorForState(token);
  }
  /** Earliest state still reachable after history entry/byte-budget eviction. */
  get retainedHistoryOriginStateToken(): HistoryStateToken {
    return this.history.retainedOriginStateToken;
  }
  /** Persistent commands after a retained checkpoint, split by applied/redo state. */
  persistentHistoryTransitionsFrom(
    token: HistoryStateToken,
  ): readonly EditorPersistentHistoryTransition[] | null {
    const transitions = this.history.transitionsFrom(token);
    if (transitions === null) return null;
    return transitions.flatMap(({ item, beforeStateToken, afterStateToken, applied }) => (
      item.changeCount === 0 && !item.linksChanged ? [] : [{
        label: item.label,
        beforeStateToken,
        afterStateToken,
        beforeContentRevision: this.contentRevisionFor(item.actorContentBefore),
        afterContentRevision: this.contentRevisionFor(item.actorContentAfter),
        applied,
      }]
    ));
  }
  /** A group is a half-built history command and cannot be traversed safely. */
  get historyJumpAvailable(): boolean { return this.group === null; }
  /** Lightweight state rows for UI; packed command payloads never leave the model. */
  get historyTimeline(): readonly EditorHistoryTimelineEntry[] {
    return [
      {
        cursor: 0,
        kind: "origin",
        label: "历史起点",
        byteSize: 0,
        actorChangeCount: 0,
        selectionChanged: false,
        linksChanged: false,
      },
      ...this.history.timeline.map(({ cursor, byteSize, item }) => ({
        cursor,
        kind: "command" as const,
        label: item.label,
        byteSize,
        actorChangeCount: item.changeCount,
        selectionChanged: item.selectionChanged,
        linksChanged: item.linksChanged,
      })),
    ];
  }
  get header(): MapHeaderPatch { return { ...this.headerPatch }; }

  /** Consume all edits since the previous drain as one contiguous patch. */
  drainDelta(): EditDelta | null {
    const delta = this.pendingDelta;
    this.pendingDelta = null;
    return delta;
  }
  get persistentRevisionSequence(): number { return this.persistentSequence; }

  setGrid(grid: MapGrid): void { this.grid = grid; }

  /**
   * Treat the current persistent contents as this session's immutable origin.
   *
   * Draft editors seed their actors through the ordinary transaction path so
   * every spatial index is built by the same code as a user edit. The seed is
   * not itself an undoable user command, though, and linked actors created
   * afterwards must allocate above every Ord the template already carries.
   */
  establishBaseline(): void {
    this.endGroup();
    this.historyBarrier();
    this.nextActorId = this.savedActors().reduce(
      (next, actor) => Math.max(next, actor.actorId + 1),
      1,
    );
    this.savedContentRevision = this.contentRevision;
  }

  /** Whether an id is live projection state rather than persistent editor data. */
  isProjectedActor(id: number): boolean { return this.projectedActors.has(id); }

  /** Live projected ids, optionally restricted to one authoring-domain owner. */
  projectedActorIds(ownerId?: string): number[] {
    const ids: number[] = [];
    for (const [id, record] of this.projectedActors) {
      if (ownerId === undefined || record.ownerId === ownerId) ids.push(id);
    }
    return ids;
  }

  /** Resolve a stable authoring key to its current editor id. */
  projectedActorId(stableKey: string): number | null {
    return this.projectedIdByStableKey.get(stableKey) ?? null;
  }

  /** Resolve a live projected editor id back to its stable authoring key. */
  projectedStableKey(id: number): string | null {
    return this.projectedActors.get(id)?.stableKey ?? null;
  }

  /** Resolve a live projected editor id to the Object/Prefab instance that owns it. */
  projectedOwnerId(id: number): string | null {
    return this.projectedActors.get(id)?.ownerId ?? null;
  }

  private projectionCell(actor: EditorActor | null): Cell | null {
    return actor !== null && actor.itemId !== MOSA_SETTINGS_ITEM_ID
      ? actorCell(actor.transform)
      : null;
  }

  private visibleLinks(
    persistent: readonly EditorLink[] = this.linkList,
    projected: readonly EditorLink[] = this.projectedLinkList,
  ): readonly EditorLink[] {
    if (projected.length === 0) return persistent;
    if (persistent.length === 0) return projected;
    return [...persistent, ...projected];
  }

  /** History snapshots and persistent operations never retain projected ids. */
  private persistentSelection(ids: readonly number[]): number[] {
    return ids.filter((id) => !this.reservedProjectedIds.has(id));
  }

  /** The actor view used by ordinary edit commands. */
  private editableActor(id: number): EditorActor | null {
    return this.reservedProjectedIds.has(id) ? null : this.actor(id);
  }

  private linksContainProjection(links: readonly EditorLink[]): boolean {
    return links.some((link) => linkMembers(link).some((id) => this.reservedProjectedIds.has(id)));
  }

  /**
   * Atomically replace the flat editor projection of Objects/Prefab instances.
   *
   * Stable keys keep their editor ids across content and owner updates. The
   * projection participates in render, link, picking and selection indexes,
   * but never enters source overrides, added actors, native save plans or Undo.
   */
  reconcileProjectedActors(
    inputs: readonly ProjectedActorInput[],
    links: readonly ProjectedLinkInput[] = [],
  ): boolean {
    const inputByStableKey = new Map<string, ProjectedActorInput>();
    for (const input of inputs) {
      if (typeof input.stableKey !== "string" || input.stableKey.trim().length === 0) {
        throw new Error("Projected actor stableKey must be a non-empty string");
      }
      if (typeof input.ownerId !== "string" || input.ownerId.trim().length === 0) {
        throw new Error(`Projected actor ${input.stableKey} ownerId must be a non-empty string`);
      }
      if (inputByStableKey.has(input.stableKey)) {
        throw new Error(`Duplicate projected actor stableKey: ${input.stableKey}`);
      }
      inputByStableKey.set(input.stableKey, input);
    }

    // Validate every relationship before allocating an id or touching an
    // index. One projected actor can belong to at most one editor link, just as
    // one native actor can belong to at most one persistent editor link.
    const claimedStableKeys = new Set<string>();
    for (const [index, link] of links.entries()) {
      if (link.kind !== "pair" && link.kind !== "group") {
        throw new Error(`Projected link ${index} has an unsupported kind`);
      }
      if (!Array.isArray(link.childStableKeys)
        || (link.kind === "pair" ? link.childStableKeys.length !== 1 : link.childStableKeys.length === 0)) {
        throw new Error(link.kind === "pair"
          ? `Projected pair link ${index} must have exactly one child`
          : `Projected group link ${index} must have at least one child`);
      }
      const members = [link.mainStableKey, ...link.childStableKeys];
      if (new Set(members).size !== members.length) {
        throw new Error(`Projected link ${index} contains a duplicate actor key`);
      }
      for (const stableKey of members) {
        if (!inputByStableKey.has(stableKey)) {
          throw new Error(`Projected link ${index} references missing actor: ${stableKey}`);
        }
        if (claimedStableKeys.has(stableKey)) {
          throw new Error(`Projected actor belongs to more than one link: ${stableKey}`);
        }
        claimedStableKeys.add(stableKey);
      }
    }

    // Build the complete next state off to the side. The allocation cursor is
    // committed only after every actor and link has been normalized.
    let allocationCursor = this.nextProjectedId;
    const nextActors = new Map<number, ProjectedActorRecord>();
    const nextIdByStableKey = new Map<string, number>();
    const newlyAllocatedIds: number[] = [];
    for (const input of inputs) {
      let id = this.projectedIdByStableKey.get(input.stableKey)
        ?? this.projectedIdTombstones.get(input.stableKey);
      if (id === undefined) {
        if (allocationCursor >= 0x7fffffff) throw new Error("Projected editor id space is exhausted");
        id = allocationCursor;
        allocationCursor += 1;
        newlyAllocatedIds.push(id);
      }
      const previous = this.projectedActors.get(id);
      const candidate = previous && projectedActorMatchesInput(previous.actor, input.actor)
        ? previous.actor
        : cloneProjectedActor(input.actor, id);
      nextActors.set(id, {
        stableKey: input.stableKey,
        ownerId: input.ownerId,
        actor: candidate,
      });
      nextIdByStableKey.set(input.stableKey, id);
    }
    const nextLinks: EditorLink[] = links.map((link) => ({
      kind: link.kind,
      main: nextIdByStableKey.get(link.mainStableKey)!,
      children: link.childStableKeys.map((stableKey) => nextIdByStableKey.get(stableKey)!),
    }));

    const actorChanges = [];
    let metadataChanged = false;
    for (const [id, previous] of this.projectedActors) {
      const next = nextActors.get(id);
      if (!next) {
        const rendered = actorRenderChange(id, previous.actor, null);
        if (rendered) actorChanges.push(rendered);
        continue;
      }
      if (previous.ownerId !== next.ownerId || previous.stableKey !== next.stableKey) metadataChanged = true;
      const rendered = actorRenderChange(id, previous.actor, next.actor);
      if (rendered) actorChanges.push(rendered);
    }
    for (const [id, next] of nextActors) {
      if (this.projectedActors.has(id)) continue;
      const rendered = actorRenderChange(id, null, next.actor);
      if (rendered) actorChanges.push(rendered);
    }

    const actorsChanged = actorChanges.length > 0 || metadataChanged;
    const linksChanged = !editorLinksEqual(this.projectedLinkList, nextLinks);
    if (!actorsChanged && !linksChanged) return false;

    const selectionBefore = [...this.selected];
    const removedIds = new Set(
      [...this.projectedActors.keys()].filter((id) => !nextActors.has(id)),
    );
    const selectionAfter = selectionBefore.filter((id) => !removedIds.has(id));
    const selectionChanged = !this.sameSelection(selectionBefore, selectionAfter);
    const linksBefore = this.visibleLinks();

    // Keep projected mode-1 actors in the multi-owner index. They remain
    // pickable beside a persistent compact actor without claiming its one
    // authoritative occupancy slot or changing placement collision rules.
    for (const [id, previous] of this.projectedActors) {
      const beforeCell = this.projectionCell(previous.actor);
      const afterCell = this.projectionCell(nextActors.get(id)?.actor ?? null);
      if (beforeCell !== null && (afterCell === null || !cellsEqual(beforeCell, afterCell))) {
        this.removeFreeCell(id, beforeCell);
      }
    }
    for (const [id, next] of nextActors) {
      const beforeCell = this.projectionCell(this.projectedActors.get(id)?.actor ?? null);
      const afterCell = this.projectionCell(next.actor);
      if (afterCell !== null && (beforeCell === null || !cellsEqual(beforeCell, afterCell))) {
        this.addFreeCell(id, afterCell);
      }
    }

    for (const id of newlyAllocatedIds) this.reservedProjectedIds.add(id);
    for (const [stableKey, id] of nextIdByStableKey) {
      this.projectedIdTombstones.set(stableKey, id);
    }
    this.nextProjectedId = allocationCursor;
    this.projectedActors = nextActors;
    this.projectedIdByStableKey = nextIdByStableKey;
    this.projectedLinkList = nextLinks;
    this.selected = new Set(selectionAfter);

    this.version += 1;
    this.enqueueDelta({
      actors: actorChanges,
      selection: selectionChanged ? { before: selectionBefore, after: selectionAfter } : null,
      links: linksChanged ? { before: linksBefore, after: this.visibleLinks() } : null,
    }, {
      actors: actorsChanged,
      selection: selectionChanged,
      links: linksChanged,
    });
    return true;
  }

  /**
   * Atomically add one brand-new projected owner without rescanning every
   * existing owner. Interactive Prefab placement uses this after the domain
   * has minted a unique instance id; destructive/history paths keep using the
   * complete reconciler above.
   */
  appendProjectedOwner(
    ownerId: string,
    inputs: readonly ProjectedActorInput[],
    links: readonly ProjectedLinkInput[] = [],
  ): boolean {
    if (typeof ownerId !== "string" || ownerId.trim().length === 0) {
      throw new Error("Projected ownerId must be a non-empty string");
    }
    if ([...this.projectedActors.values()].some((record) => record.ownerId === ownerId)) {
      throw new Error(`Projected owner already exists: ${ownerId}`);
    }

    const inputByStableKey = new Map<string, ProjectedActorInput>();
    for (const input of inputs) {
      if (input.ownerId !== ownerId) {
        throw new Error(`Projected actor ${input.stableKey} does not belong to owner ${ownerId}`);
      }
      if (typeof input.stableKey !== "string" || input.stableKey.trim().length === 0) {
        throw new Error("Projected actor stableKey must be a non-empty string");
      }
      if (inputByStableKey.has(input.stableKey) || this.projectedIdByStableKey.has(input.stableKey)) {
        throw new Error(`Duplicate projected actor stableKey: ${input.stableKey}`);
      }
      inputByStableKey.set(input.stableKey, input);
    }

    const claimedStableKeys = new Set<string>();
    for (const [index, link] of links.entries()) {
      if (link.kind !== "pair" && link.kind !== "group") {
        throw new Error(`Projected link ${index} has an unsupported kind`);
      }
      if (!Array.isArray(link.childStableKeys)
        || (link.kind === "pair" ? link.childStableKeys.length !== 1 : link.childStableKeys.length === 0)) {
        throw new Error(link.kind === "pair"
          ? `Projected pair link ${index} must have exactly one child`
          : `Projected group link ${index} must have at least one child`);
      }
      const members = [link.mainStableKey, ...link.childStableKeys];
      if (new Set(members).size !== members.length) {
        throw new Error(`Projected link ${index} contains a duplicate actor key`);
      }
      for (const stableKey of members) {
        if (!inputByStableKey.has(stableKey)) {
          throw new Error(`Projected link ${index} references missing actor: ${stableKey}`);
        }
        if (claimedStableKeys.has(stableKey)) {
          throw new Error(`Projected actor belongs to more than one link: ${stableKey}`);
        }
        claimedStableKeys.add(stableKey);
      }
    }

    let allocationCursor = this.nextProjectedId;
    const additions: ProjectedActorRecord[] = [];
    const idByStableKey = new Map<string, number>();
    for (const input of inputs) {
      let id = this.projectedIdTombstones.get(input.stableKey);
      if (id !== undefined && this.projectedActors.has(id)) {
        throw new Error(`Projected actor id is already active: ${input.stableKey}`);
      }
      if (id === undefined) {
        if (allocationCursor >= 0x7fffffff) throw new Error("Projected editor id space is exhausted");
        id = allocationCursor;
        allocationCursor += 1;
      }
      additions.push({
        stableKey: input.stableKey,
        ownerId,
        actor: cloneProjectedActor(input.actor, id),
      });
      idByStableKey.set(input.stableKey, id);
    }
    const nextLinks: EditorLink[] = links.map((link) => ({
      kind: link.kind,
      main: idByStableKey.get(link.mainStableKey)!,
      children: link.childStableKeys.map((stableKey) => idByStableKey.get(stableKey)!),
    }));
    if (additions.length === 0 && nextLinks.length === 0) return false;

    const linksBefore = this.visibleLinks();
    const actorChanges = additions.flatMap((record) => {
      const rendered = actorRenderChange(record.actor.id, null, record.actor);
      return rendered ? [rendered] : [];
    });
    for (const record of additions) {
      const id = record.actor.id;
      this.projectedActors.set(id, record);
      this.projectedIdByStableKey.set(record.stableKey, id);
      this.projectedIdTombstones.set(record.stableKey, id);
      this.reservedProjectedIds.add(id);
      const cell = this.projectionCell(record.actor);
      if (cell !== null) this.addFreeCell(id, cell);
    }
    this.nextProjectedId = allocationCursor;
    this.projectedLinkList = [...this.projectedLinkList, ...nextLinks];
    this.version += 1;
    this.enqueueDelta({
      actors: actorChanges,
      selection: null,
      links: nextLinks.length > 0 ? { before: linksBefore, after: this.visibleLinks() } : null,
    }, {
      actors: actorChanges.length > 0,
      selection: false,
      links: nextLinks.length > 0,
    });
    return true;
  }

  /**
   * Replace one projected owner without rebuilding unrelated Object/Prefab
   * instances. Stable keys reclaim their numeric viewport ids, deleted keys
   * keep tombstones, and only this owner's actor/link deltas are emitted.
   */
  reconcileProjectedOwner(
    ownerId: string,
    inputs: readonly ProjectedActorInput[],
    links: readonly ProjectedLinkInput[] = [],
  ): boolean {
    if (typeof ownerId !== "string" || ownerId.trim().length === 0) {
      throw new Error("Projected ownerId must be a non-empty string");
    }

    const existingIds = new Set(this.projectedActorIds(ownerId));
    const inputByStableKey = new Map<string, ProjectedActorInput>();
    for (const input of inputs) {
      if (input.ownerId !== ownerId) {
        throw new Error(`Projected actor ${input.stableKey} does not belong to owner ${ownerId}`);
      }
      if (typeof input.stableKey !== "string" || input.stableKey.trim().length === 0) {
        throw new Error("Projected actor stableKey must be a non-empty string");
      }
      const activeId = this.projectedIdByStableKey.get(input.stableKey);
      if (inputByStableKey.has(input.stableKey)
        || (activeId !== undefined && !existingIds.has(activeId))) {
        throw new Error(`Duplicate projected actor stableKey: ${input.stableKey}`);
      }
      inputByStableKey.set(input.stableKey, input);
    }

    const claimedStableKeys = new Set<string>();
    for (const [index, link] of links.entries()) {
      if (link.kind !== "pair" && link.kind !== "group") {
        throw new Error(`Projected link ${index} has an unsupported kind`);
      }
      if (!Array.isArray(link.childStableKeys)
        || (link.kind === "pair" ? link.childStableKeys.length !== 1 : link.childStableKeys.length === 0)) {
        throw new Error(link.kind === "pair"
          ? `Projected pair link ${index} must have exactly one child`
          : `Projected group link ${index} must have at least one child`);
      }
      const members = [link.mainStableKey, ...link.childStableKeys];
      if (new Set(members).size !== members.length) {
        throw new Error(`Projected link ${index} contains a duplicate actor key`);
      }
      for (const stableKey of members) {
        if (!inputByStableKey.has(stableKey)) {
          throw new Error(`Projected link ${index} references missing actor: ${stableKey}`);
        }
        if (claimedStableKeys.has(stableKey)) {
          throw new Error(`Projected actor belongs to more than one link: ${stableKey}`);
        }
        claimedStableKeys.add(stableKey);
      }
    }

    let allocationCursor = this.nextProjectedId;
    const nextActors = new Map<number, ProjectedActorRecord>();
    const nextIdByStableKey = new Map<string, number>();
    const newlyAllocatedIds: number[] = [];
    for (const input of inputs) {
      let id = this.projectedIdByStableKey.get(input.stableKey)
        ?? this.projectedIdTombstones.get(input.stableKey);
      if (id !== undefined && this.projectedActors.has(id) && !existingIds.has(id)) {
        throw new Error(`Projected actor id is already active: ${input.stableKey}`);
      }
      if (id === undefined) {
        if (allocationCursor >= 0x7fffffff) throw new Error("Projected editor id space is exhausted");
        id = allocationCursor;
        allocationCursor += 1;
        newlyAllocatedIds.push(id);
      }
      const previous = this.projectedActors.get(id);
      const candidate = previous && projectedActorMatchesInput(previous.actor, input.actor)
        ? previous.actor
        : cloneProjectedActor(input.actor, id);
      nextActors.set(id, { stableKey: input.stableKey, ownerId, actor: candidate });
      nextIdByStableKey.set(input.stableKey, id);
    }
    const nextOwnerLinks: EditorLink[] = links.map((link) => ({
      kind: link.kind,
      main: nextIdByStableKey.get(link.mainStableKey)!,
      children: link.childStableKeys.map((stableKey) => nextIdByStableKey.get(stableKey)!),
    }));

    let insertedOwnerLinks = false;
    const nextProjectedLinks: EditorLink[] = [];
    for (const link of this.projectedLinkList) {
      if (linkMembers(link).some((id) => existingIds.has(id))) {
        if (!insertedOwnerLinks) {
          nextProjectedLinks.push(...nextOwnerLinks);
          insertedOwnerLinks = true;
        }
        continue;
      }
      nextProjectedLinks.push(link);
    }
    if (!insertedOwnerLinks) nextProjectedLinks.push(...nextOwnerLinks);

    const actorChanges = [];
    let metadataChanged = false;
    for (const id of existingIds) {
      const previous = this.projectedActors.get(id);
      if (!previous) continue;
      const next = nextActors.get(id);
      if (!next) {
        const rendered = actorRenderChange(id, previous.actor, null);
        if (rendered) actorChanges.push(rendered);
        continue;
      }
      if (previous.ownerId !== next.ownerId || previous.stableKey !== next.stableKey) metadataChanged = true;
      const rendered = actorRenderChange(id, previous.actor, next.actor);
      if (rendered) actorChanges.push(rendered);
    }
    for (const [id, next] of nextActors) {
      if (existingIds.has(id)) continue;
      const rendered = actorRenderChange(id, null, next.actor);
      if (rendered) actorChanges.push(rendered);
    }

    const actorsChanged = actorChanges.length > 0 || metadataChanged;
    const linksChanged = !editorLinksEqual(this.projectedLinkList, nextProjectedLinks);
    if (!actorsChanged && !linksChanged) return false;

    const selectionBefore = [...this.selected];
    const removedIds = new Set([...existingIds].filter((id) => !nextActors.has(id)));
    const selectionAfter = selectionBefore.filter((id) => !removedIds.has(id));
    const selectionChanged = !this.sameSelection(selectionBefore, selectionAfter);
    const linksBefore = this.visibleLinks();

    for (const id of existingIds) {
      const previous = this.projectedActors.get(id);
      if (!previous) continue;
      const beforeCell = this.projectionCell(previous.actor);
      const afterCell = this.projectionCell(nextActors.get(id)?.actor ?? null);
      if (beforeCell !== null && (afterCell === null || !cellsEqual(beforeCell, afterCell))) {
        this.removeFreeCell(id, beforeCell);
      }
    }
    for (const [id, next] of nextActors) {
      const beforeCell = this.projectionCell(this.projectedActors.get(id)?.actor ?? null);
      const afterCell = this.projectionCell(next.actor);
      if (afterCell !== null && (beforeCell === null || !cellsEqual(beforeCell, afterCell))) {
        this.addFreeCell(id, afterCell);
      }
    }

    for (const id of existingIds) {
      const previous = this.projectedActors.get(id);
      if (previous) this.projectedIdByStableKey.delete(previous.stableKey);
      this.projectedActors.delete(id);
    }
    for (const id of newlyAllocatedIds) this.reservedProjectedIds.add(id);
    for (const [id, record] of nextActors) {
      this.projectedActors.set(id, record);
      this.projectedIdByStableKey.set(record.stableKey, id);
      this.projectedIdTombstones.set(record.stableKey, id);
      this.reservedProjectedIds.add(id);
    }
    this.nextProjectedId = allocationCursor;
    this.projectedLinkList = nextProjectedLinks;
    this.selected = new Set(selectionAfter);

    this.version += 1;
    this.enqueueDelta({
      actors: actorChanges,
      selection: selectionChanged ? { before: selectionBefore, after: selectionAfter } : null,
      links: linksChanged ? { before: linksBefore, after: this.visibleLinks() } : null,
    }, {
      actors: actorsChanged,
      selection: selectionChanged,
      links: linksChanged,
    });
    return true;
  }

  removeProjectedOwner(ownerId: string): boolean {
    return this.reconcileProjectedOwner(ownerId, [], []);
  }

  /** The actor behind an id, or null when it is deleted or never existed. */
  actor(id: number): EditorActor | null {
    const projected = this.projectedActors.get(id);
    if (projected) return projected.actor;
    if (id < 0) return this.added.get(id) ?? null;
    if (this.overrides.has(id)) return this.overrides.get(id) as EditorActor | null;
    return id >= 0 && id < this.source.count ? this.source.at(id) : null;
  }

  /** Every live actor, including source records hidden by the single-owner cell index. */
  actors(): EditorActor[] {
    const actors: EditorActor[] = [];
    for (let id = 0; id < this.source.count; id += 1) {
      const actor = this.actor(id);
      if (actor) actors.push(actor);
    }
    for (const actor of this.added.values()) actors.push(actor);
    for (const projected of this.projectedActors.values()) actors.push(projected.actor);
    return actors;
  }

  isSelected(id: number): boolean { return this.selected.has(id); }

  /** The mode the actor's native class will choose on the next game save. */
  transformModeOf(actor: EditorActor): PersistentTransformMode {
    return this.transformModes?.get(actor.itemId) ?? actor.transform.mode;
  }

  /** What the actor can actually persist, without changing untouched source bytes. */
  persistentTransformOf(actor: EditorActor): EditorTransform {
    return transformForMode(actor.transform, this.transformModeOf(actor));
  }

  /** The id occupying a cell, or null when it is free. */
  occupantAt(cell: Cell): number | null {
    const id = this.occupancy.get(cell);
    if (id === null) return null;
    const actor = this.actor(id);
    return actor && actor.transform.mode === 1 && cellsEqual(actor.transform.cell, cell) ? id : null;
  }

  private occupancyCell(actor: EditorActor | null): Cell | null {
    return actor?.itemId !== MOSA_SETTINGS_ITEM_ID
      && actor?.transform.mode === 1 && this.occupancy.contains(actor.transform.cell)
      ? actor.transform.cell
      : null;
  }

  private freeCell(actor: EditorActor | null): Cell | null {
    return actor !== null
      && actor.itemId !== MOSA_SETTINGS_ITEM_ID
      && this.occupancyCell(actor) === null
      ? actorCell(actor.transform)
      : null;
  }

  private addFreeCell(id: number, cell: Cell): void {
    this.freeIds.add(id);
    const key = indexedCellKey(cell);
    if (key === null) {
      this.unindexedFreeIds.add(id);
      return;
    }
    const existing = this.freeCellIndex.get(key);
    if (existing) existing.ids.add(id);
    else this.freeCellIndex.set(key, { cell: [...cell], ids: new Set([id]) });
  }

  private removeFreeCell(id: number, cell: Cell): void {
    this.freeIds.delete(id);
    const key = indexedCellKey(cell);
    if (key === null) {
      this.unindexedFreeIds.delete(id);
      return;
    }
    const bucket = this.freeCellIndex.get(key);
    if (!bucket) return;
    bucket.ids.delete(id);
    if (bucket.ids.size === 0) this.freeCellIndex.delete(key);
  }

  /* ---------------------------------------------------------------------- *
   * Transactions
   * ---------------------------------------------------------------------- */

  private entry(id: number): Entry {
    if (this.reservedProjectedIds.has(id)) return undefined;
    if (id < 0) return this.added.has(id) ? this.added.get(id) : undefined;
    return this.overrides.has(id) ? this.overrides.get(id) : undefined;
  }

  private write(id: number, value: Entry): void {
    if (this.reservedProjectedIds.has(id)) return;
    const previous = this.actor(id);
    const previousEntry = this.entry(id);
    const normalized = id >= 0
      && id < this.source.count
      && value !== undefined
      && value !== null
      && actorsEqual(value, this.source.at(id))
      ? undefined
      : value;
    if (id >= 0) {
      if (previousEntry === null) this.removedSourceCount -= 1;
      else if (previousEntry !== undefined) this.modifiedSourceCount -= 1;
      if (normalized === null) this.removedSourceCount += 1;
      else if (normalized !== undefined) this.modifiedSourceCount += 1;
    }
    if (id < 0) {
      if (normalized === undefined || normalized === null) this.added.delete(id);
      else this.added.set(id, normalized);
    } else if (normalized === undefined) {
      this.overrides.delete(id);
    } else {
      this.overrides.set(id, normalized);
    }
    const next = this.actor(id);
    if ((previous === null) !== (next === null)
      || previous?.itemId !== next?.itemId || previous?.actorId !== next?.actorId) {
      this.structureVersion += 1;
    }
    const previousOccupancyCell = this.occupancyCell(previous);
    const nextOccupancyCell = this.occupancyCell(next);
    const sameOccupancyCell = previousOccupancyCell !== null
      && nextOccupancyCell !== null
      && cellsEqual(previousOccupancyCell, nextOccupancyCell);
    if (previousOccupancyCell !== null && !sameOccupancyCell
      && this.occupancy.get(previousOccupancyCell) === id) {
      this.occupancy.delete(previousOccupancyCell);
    }
    if (nextOccupancyCell !== null && !sameOccupancyCell) this.occupancy.set(nextOccupancyCell, id);

    // Free actors use a multi-owner cell index. Keeping an unchanged cell in
    // place is important for paint: otherwise every modified actor would churn
    // a Set and, for grid actors, potentially a whole 16 KiB occupancy chunk.
    const previousFreeCell = this.freeCell(previous);
    const nextFreeCell = this.freeCell(next);
    const sameFreeCell = previousFreeCell !== null
      && nextFreeCell !== null
      && cellsEqual(previousFreeCell, nextFreeCell);
    if (previousFreeCell !== null && !sameFreeCell) this.removeFreeCell(id, previousFreeCell);
    if (nextFreeCell !== null && !sameFreeCell) this.addFreeCell(id, nextFreeCell);
  }

  private sameEntry(a: Entry, b: Entry): boolean {
    if (a === undefined || b === undefined) return a === b;
    if (a === null || b === null) return a === b;
    return actorsEqual(a, b);
  }

  private sameSelection(a: readonly number[], b: readonly number[]): boolean {
    if (a.length !== b.length) return false;
    const ids = new Set(a);
    return ids.size === b.length && b.every((id) => ids.has(id));
  }

  private enqueueDelta(
    changes: RenderDeltaChanges,
    axes: Partial<Record<keyof RevisionVector, boolean>>,
  ): void {
    const from = this.revisions;
    const to = { ...from };
    for (const axis of ["actors", "selection", "links", "header"] as const) {
      if (axes[axis]) to[axis] += 1;
    }
    this.revisionState = to;
    this.pendingDelta = mergeEditDeltas(
      this.pendingDelta,
      makeRenderDelta(this.editSessionId, from, to, changes),
    );
  }

  /**
   * Run `body`, recording enough to take it back.
   *
   * Returns whether anything actually changed: a click that lands on an
   * occupied cell with the same block already in it should not consume an undo
   * step, and neither should a drag that ends where it started.
   */
  // 中文：在一个事务中执行修改，并生成渲染增量与撤销记录。
  transaction(label: string, body: (draft: EditDraft) => void): boolean {
    const actorContentBefore = this.currentActorContentRevision;
    const selectionRevisionBefore = this.revisionState.selection;
    const nextIdBefore = this.nextId;
    const nextActorIdBefore = this.nextActorId;
    const snapshots = new Map<number, Snapshot>();
    const remember = (id: number): void => {
      if (!snapshots.has(id)) snapshots.set(id, { id, before: this.entry(id), after: undefined });
    };
    const draft: EditDraft = {
      get: (id) => this.editableActor(id),
      set: (id, actor) => {
        if (this.reservedProjectedIds.has(id)) return;
        remember(id);
        this.write(id, actor === null || actor === undefined ? actor : { ...actor, id });
      },
      create: (actor) => {
        const id = this.nextId;
        this.nextId -= 1;
        remember(id);
        this.write(id, { ...actor, id });
        return id;
      },
      link: (next) => {
        if (!this.linksContainProjection(next)) this.linkList = next;
      },
      links: () => this.linkList,
      allocateActorId: () => this.allocateActorId(),
      select: (ids) => {
        this.selected = new Set(ids);
        if (ids.length > 0) this.regionSelectionState = null;
      },
    };
    const selectionBefore = [...this.selected];
    const historySelectionBefore = this.persistentSelection(selectionBefore);
    const regionBefore = cloneRegionSelection(this.regionSelectionState);
    const linksBefore = this.linkList;
    const visibleLinksBefore = this.visibleLinks();
    try {
      body(draft);
    } catch (error) {
      // A failed chunk must not leave writes that have neither history nor a
      // render delta. Restoring through `write` also repairs both spatial
      // indexes, while the allocation cursors make a retry deterministic.
      for (const snapshot of [...snapshots.values()].reverse()) {
        this.write(snapshot.id, snapshot.before);
      }
      this.linkList = linksBefore;
      this.selected = new Set(selectionBefore);
      this.regionSelectionState = regionBefore;
      this.nextId = nextIdBefore;
      this.nextActorId = nextActorIdBefore;
      throw error;
    }
    const changes = [...snapshots.values()]
      .map((snapshot) => ({ ...snapshot, after: this.entry(snapshot.id) }))
      .filter((snapshot) => !this.sameEntry(snapshot.before, snapshot.after));
    const linksChanged = this.linkList !== linksBefore;
    const selectionAfter = [...this.selected];
    const historySelectionAfter = this.persistentSelection(selectionAfter);
    const regionAfter = cloneRegionSelection(this.regionSelectionState);
    const selectionChanged = !this.sameSelection(selectionBefore, selectionAfter)
      || !regionSelectionsEqual(regionBefore, regionAfter);
    if (changes.length === 0 && !linksChanged && !selectionChanged) return false;
    const historySelectionChanged = !this.sameSelection(historySelectionBefore, historySelectionAfter)
      || !regionSelectionsEqual(regionBefore, regionAfter);
    const affectsHistory = changes.length > 0 || linksChanged || historySelectionChanged;
    const transactionOwnsSelectionChange = selectionChanged
      && this.revisionState.selection === selectionRevisionBefore;
    if (affectsHistory) this.clearHistoryRedo();
    if (changes.length > 0 || linksChanged) {
      this.currentActorContentRevision = this.nextActorContentRevision;
      this.nextActorContentRevision += 1;
    }
    this.persistentSequence += Number(changes.length > 0) + Number(linksChanged);
    this.version += 1;
    this.enqueueDelta({
      actors: changes.flatMap((change) => {
        const rendered = actorRenderChange(change.id, change.before, change.after);
        return rendered ? [rendered] : [];
      }),
      selection: transactionOwnsSelectionChange
        ? { before: selectionBefore, after: selectionAfter }
        : null,
      links: linksChanged ? { before: visibleLinksBefore, after: this.visibleLinks() } : null,
    }, {
      actors: changes.length > 0,
      selection: transactionOwnsSelectionChange,
      links: linksChanged,
    });
    if (!affectsHistory) return true;
    if (this.group) {
      if (!this.group.undoable) {
        // An oversized grouped edit has no command to carry state identity.
        // Keep its barrier token aligned with every later chunk in the group.
        this.historyBarrier();
        return true;
      }
      // Merged rather than pushed: the earliest `before` and the latest `after`
      // of each actor together are exactly the inverse of the whole gesture,
      // however many transactions it took to get there.
      for (const change of changes) {
        const existing = this.group.changes.get(change.id);
        if (existing) {
          this.group.changeBytes -= packedSnapshotByteSize(existing);
          existing.after = change.after;
          this.group.changeBytes += packedSnapshotByteSize(existing);
        } else {
          this.group.changes.set(change.id, { ...change });
          this.group.changeBytes += packedSnapshotByteSize(change);
        }
      }
      const commandBytes = this.group.changeBytes + packedCommandFixedByteSize(
        this.group.label,
        this.group.selectionBefore,
        historySelectionAfter,
        this.group.linksBefore,
        this.linkList,
        this.group.regionBefore,
        regionAfter,
      );
      if (commandBytes > this.history.limits.commandBytes) {
        this.group.changes.clear();
        this.group.changeBytes = 0;
        this.group.undoable = false;
        this.historyBarrier();
      }
      return true;
    }
    this.remember({
      label,
      changes,
      selectionBefore: historySelectionBefore,
      selectionAfter: historySelectionAfter,
      regionBefore,
      regionAfter,
      actorContentBefore,
      actorContentAfter: this.currentActorContentRevision,
      linksBefore,
      linksAfter: this.linkList,
    });
    return true;
  }

  /**
   * The next unused `Ord`, for an actor that is about to be linked.
   *
   * Only linked actors need one: the game writes 0 for every plain block, and
   * 88,202 of the reference map's 89,557 actors carry exactly that.
   */
  private allocateActorId(): number {
    const id = this.nextActorId;
    this.nextActorId += 1;
    return id;
  }

  private remember(command: EditCommandInput): void {
    const byteSize = packedEditCommandByteSize(command);
    this.history.recordLazy(byteSize, () => new PackedEditCommand(command));
    this.historyVersion += 1;
  }

  private clearHistoryRedo(): void {
    if (!this.history.canRedo) return;
    this.history.clearRedo();
    this.historyVersion += 1;
  }

  private historyBarrier(): void {
    this.history.barrier();
    this.historyVersion += 1;
  }

  // 中文：把后续修改归入同一个撤销条目。
  /**
   * Collect everything until `endGroup` into one entry in the undo stack.
   *
   * A stroke lands an edit per cell it crosses, but the user made one gesture
   * and expects one press of Ctrl+Z to take it back -- the same promise a
   * region fill keeps by being a single transaction to begin with. Nesting is
   * not supported and not needed: a second `beginGroup` closes the first.
   */
  beginGroup(label: string): void {
    if (this.group) this.endGroup();
    this.group = {
      label,
      changes: new Map(),
      changeBytes: 0,
      undoable: true,
      selectionBefore: this.persistentSelection([...this.selected]),
      regionBefore: cloneRegionSelection(this.regionSelectionState),
      linksBefore: this.linkList,
      actorContentBefore: this.currentActorContentRevision,
    };
    this.historyVersion += 1;
  }

  // 中文：结束撤销组；无实际变化时不记录。
  endGroup(): void {
    const group = this.group;
    this.group = null;
    if (!group) return;
    this.historyVersion += 1;
    if (!group.undoable) return;
    const changes = [...group.changes.values()].filter((change) => !this.sameEntry(change.before, change.after));
    const selectionAfter = this.persistentSelection([...this.selected]);
    const regionAfter = cloneRegionSelection(this.regionSelectionState);
    const contentChanged = changes.length > 0 || group.linksBefore !== this.linkList;
    if (!contentChanged) this.currentActorContentRevision = group.actorContentBefore;
    if (
      !contentChanged
      && this.sameSelection(group.selectionBefore, selectionAfter)
      && regionSelectionsEqual(group.regionBefore, regionAfter)
    ) {
      return;
    }
    this.remember({
      label: group.label,
      changes,
      selectionBefore: group.selectionBefore,
      selectionAfter,
      regionBefore: group.regionBefore,
      regionAfter,
      actorContentBefore: group.actorContentBefore,
      actorContentAfter: this.currentActorContentRevision,
      linksBefore: group.linksBefore,
      linksAfter: this.linkList,
    });
  }

  private replay(command: PackedEditCommand, direction: "before" | "after"): void {
    const actorEntriesBefore = new Map<number, Entry>();
    for (let index = 0; index < command.changeCount; index += 1) {
      const id = command.changeId(index);
      actorEntriesBefore.set(id, this.entry(id));
    }
    const linksBefore = this.linkList;
    const visibleLinksBefore = this.visibleLinks();
    const selectionBefore = [...this.selected];
    const selectedProjections = selectionBefore.filter((id) => this.isProjectedActor(id));
    const regionBefore = cloneRegionSelection(this.regionSelectionState);
    for (let index = 0; index < command.changeCount; index += 1) {
      this.write(command.changeId(index), command.entry(index, direction));
    }
    this.linkList = direction === "before" ? command.linksBefore : command.linksAfter;
    this.selected = new Set([
      ...(direction === "before" ? command.selectionBefore : command.selectionAfter),
      ...selectedProjections,
    ]);
    this.regionSelectionState = direction === "before" ? command.regionBefore : command.regionAfter;
    this.currentActorContentRevision = direction === "before" ? command.actorContentBefore : command.actorContentAfter;
    this.version += 1;
    const actorChanges = [];
    for (let index = 0; index < command.changeCount; index += 1) {
      const id = command.changeId(index);
      const rendered = actorRenderChange(id, actorEntriesBefore.get(id), this.entry(id));
      if (rendered) actorChanges.push(rendered);
    }
    const selectionAfter = [...this.selected];
    const linksChanged = linksBefore !== this.linkList;
    const selectionChanged = !this.sameSelection(selectionBefore, selectionAfter)
      || !regionSelectionsEqual(regionBefore, this.regionSelectionState);
    this.persistentSequence += Number(command.changeCount > 0) + Number(linksChanged);
    this.enqueueDelta({
      actors: actorChanges,
      selection: selectionChanged ? { before: selectionBefore, after: selectionAfter } : null,
      links: linksChanged ? { before: visibleLinksBefore, after: this.visibleLinks() } : null,
    }, {
      actors: actorChanges.length > 0,
      selection: selectionChanged,
      links: linksChanged,
    });
  }

  // 中文：撤销最近一条历史命令。
  undo(): boolean {
    // A gesture still in progress is closed rather than ignored: it has already
    // changed the map, so it is the first thing an undo should take back.
    this.endGroup();
    const command = this.history.takeUndo();
    if (!command) return false;
    this.historyVersion += 1;
    this.replay(command, "before");
    return true;
  }

  // 中文：重做最近被撤销的命令。
  redo(): boolean {
    this.endGroup();
    const command = this.history.takeRedo();
    if (!command) return false;
    this.historyVersion += 1;
    this.replay(command, "after");
    return true;
  }

  /** Drop a failed cross-model action's replay branch without changing content. */
  discardRedo(): void {
    this.clearHistoryRedo();
  }

  /** Jump along the existing branch; unlike a transaction this never records. */
  jumpHistory(cursor: number): boolean {
    if (this.group !== null) return false;
    const moved = this.history.jumpTo(cursor, (command, direction) => this.replay(command, direction));
    if (moved) this.historyVersion += 1;
    return moved;
  }

  /** Whether an opaque checkpoint is still retained on this branch. */
  hasHistoryState(token: HistoryStateToken): boolean {
    return this.group === null && this.history.hasState(token);
  }

  /** Jump to an exact retained checkpoint even if its display cursor shifted. */
  jumpHistoryState(token: HistoryStateToken): boolean {
    if (this.group !== null) return false;
    const before = this.history.stateToken;
    const reached = this.history.jumpToState(token, (command, direction) => this.replay(command, direction));
    if (reached && this.history.stateToken !== before) this.historyVersion += 1;
    return reached;
  }

  /* ---------------------------------------------------------------------- *
   * Selection
   * ---------------------------------------------------------------------- */

  select(ids: readonly number[], mode: "replace" | "add" | "toggle" = "replace"): void {
    const before = [...this.selected];
    const historyBefore = this.persistentSelection(before);
    const regionBefore = cloneRegionSelection(this.regionSelectionState);
    const next = mode === "replace" ? new Set<number>() : new Set(this.selected);
    for (const id of ids) {
      if (mode === "toggle" && next.has(id)) next.delete(id);
      else next.add(id);
    }
    const regionAfter = next.size > 0 ? null : regionBefore;
    // Only bump the revision when either mutually-exclusive selection shape
    // really moved: selection is read on every frame and a rebuild is not free.
    if (this.sameSelection(before, [...next])
      && regionSelectionsEqual(regionBefore, regionAfter)) return;
    this.selected = next;
    this.regionSelectionState = regionAfter;
    const after = [...next];
    const historyAfter = this.persistentSelection(after);
    const affectsHistory = !this.sameSelection(historyBefore, historyAfter)
      || !regionSelectionsEqual(regionBefore, regionAfter);
    if (affectsHistory) this.clearHistoryRedo();
    this.version += 1;
    this.enqueueDelta({ selection: { before, after } }, { selection: true });
    if (!this.group && affectsHistory) {
      const label = after.length === 0
        ? "清除选择"
        : mode === "add"
          ? `追加选择 ${after.length} 个`
          : mode === "toggle"
            ? `切换选择 ${after.length} 个`
            : `选择 ${after.length} 个`;
      this.remember({
        label,
        changes: [],
        selectionBefore: historyBefore,
        selectionAfter: historyAfter,
        regionBefore,
        regionAfter,
        actorContentBefore: this.currentActorContentRevision,
        actorContentAfter: this.currentActorContentRevision,
        linksBefore: this.linkList,
        linksAfter: this.linkList,
      });
    }
  }

  /** Clear either selection shape as one undoable operation. */
  clearSelection(): void {
    const before = [...this.selected];
    const historyBefore = this.persistentSelection(before);
    const regionBefore = cloneRegionSelection(this.regionSelectionState);
    if (before.length === 0 && regionBefore === null) return;
    this.selected.clear();
    this.regionSelectionState = null;
    const affectsHistory = historyBefore.length > 0 || regionBefore !== null;
    if (affectsHistory) this.clearHistoryRedo();
    this.version += 1;
    this.enqueueDelta({ selection: { before, after: [] } }, { selection: true });
    if (!this.group && affectsHistory) {
      this.remember({
        label: regionBefore === null ? "清除选择" : "清除区域选择",
        changes: [],
        selectionBefore: historyBefore,
        selectionAfter: [],
        regionBefore,
        regionAfter: null,
        actorContentBefore: this.currentActorContentRevision,
        actorContentAfter: this.currentActorContentRevision,
        linksBefore: this.linkList,
        linksAfter: this.linkList,
      });
    }
  }

  /** Replace the persistent region selection, atomically clearing actor IDs. */
  setRegionSelection(next: RegionSelection | null, label?: string): boolean {
    const regionBefore = cloneRegionSelection(this.regionSelectionState);
    const regionAfter = cloneRegionSelection(next);
    const selectionBefore = [...this.selected];
    const selectionAfter = regionAfter === null ? selectionBefore : [];
    if (this.sameSelection(selectionBefore, selectionAfter)
      && regionSelectionsEqual(regionBefore, regionAfter)) return false;

    this.selected = new Set(selectionAfter);
    this.regionSelectionState = regionAfter;
    this.clearHistoryRedo();
    this.version += 1;
    this.enqueueDelta({ selection: { before: selectionBefore, after: selectionAfter } }, { selection: true });
    if (!this.group) {
      this.remember({
        label: label ?? (regionAfter === null
          ? "清除区域选择"
          : regionBefore === null ? "创建区域选择" : "调整区域选择"),
        changes: [],
        selectionBefore: this.persistentSelection(selectionBefore),
        selectionAfter: this.persistentSelection(selectionAfter),
        regionBefore,
        regionAfter,
        actorContentBefore: this.currentActorContentRevision,
        actorContentAfter: this.currentActorContentRevision,
        linksBefore: this.linkList,
        linksAfter: this.linkList,
      });
    }
    return true;
  }

  /** Drop ids that no longer resolve, after a delete or an undo. */
  private pruneSelection(): void {
    const alive = [...this.selected].filter((id) => this.actor(id) !== null);
    if (alive.length !== this.selected.size) this.selected = new Set(alive);
  }

  /* ---------------------------------------------------------------------- *
   * Operations
   * ---------------------------------------------------------------------- */

  /**
   * Put one actor down, replacing whatever grid-aligned actor it lands on.
   *
   * Two actors in one cell is a thing the game's own editor cannot produce, and
   * it is invisible until something clips. Returns null when the cell already
   * holds exactly this actor: repeating a placement over ground it already
   * covers should cost nothing, leave the record that is there alone, and not
   * consume an undo step.
   *
   * Only called from inside a transaction, so a fill is one entry in the undo
   * stack however many cells it touched.
   */
  private put(draft: EditDraft, actor: NewActor): number | null {
    // Item 999 is the hidden MOSA settings singleton. It is created only by
    // setMosaSettingsParams; treating it as a brush item would create invisible,
    // malformed duplicates that the V panel could no longer decode.
    if (actor.itemId === MOSA_SETTINGS_ITEM_ID) return null;
    const persistable = {
      ...actor,
      transform: clampToGrid(this.persistentTransformOf({ ...actor, id: -1 }), this.grid),
    };
    if (persistable.transform.mode === 1) {
      const occupant = this.occupantAt(persistable.transform.cell);
      if (occupant !== null) {
        const current = this.actor(occupant);
        if (current && actorsEqual(current, { ...persistable, id: current.id })) return null;
        draft.set(occupant, null);
      }
    }
    return draft.create(persistable);
  }

  /** Put an actor in a cell. */
  place(request: PlacementRequest): number | null {
    let placed: number | null = null;
    const occupant = this.occupantAt(request.cell);
    this.transaction(occupant === null ? "放置" : "替换", (draft) => {
      placed = this.put(draft, {
        itemId: request.itemId,
        actorId: 0,
        color: request.color === null ? null : linearRgb(request.color),
        params: [...(request.params ?? [])],
        transform: placedTransform(request.transformMode ?? 1, request.cell, request.rotationIndex),
      });
    });
    return placed;
  }

  /**
   * Put down both halves of a 功能套件 and connect them.
   *
   * One transaction, because a 传送门 with no exit is not a partial success --
   * the partner has no entry in the build menu, so nothing the user could do
   * afterwards would complete it. Both halves get an `Ord` here, which is the
   * only reason the connect map can name them. In gaps mode both cells must be
   * empty; a kit cannot be partially placed.
   */
  placePair(
    placement: PairPlacement,
    policy: PlaceBrushPolicy = "replace",
  ): { main: number; partner: number } | null {
    const mainCell = clampCell(placement.main.cell, this.grid);
    const partnerCell = clampCell(placement.partner.cell, this.grid);
    if (cellsEqual(mainCell, partnerCell)) return null;
    // A kit is indivisible: "gaps" either finds room for both halves or writes
    // neither. Check before allocating actor IDs or opening a transaction so a
    // rejected second aim has no observable side effect at all.
    if (policy === "gaps"
      && (this.occupantAt(mainCell) !== null || this.occupantAt(partnerCell) !== null)) return null;
    // Replacing one member would leave its existing link naming a removed id.
    // Reject before the transaction so neither half nor an Ord is committed.
    for (const cell of [mainCell, partnerCell]) {
      const occupant = this.occupantAt(cell);
      if (occupant !== null && linkOf(this.linkList, occupant) !== null) return null;
    }

    let result: { main: number; partner: number } | null = null;
    this.transaction("放置套件", (draft) => {
      const spawn = (request: PlacementRequest): number | null => this.put(draft, {
        itemId: request.itemId,
        actorId: draft.allocateActorId(),
        color: request.color === null ? null : linearRgb(request.color),
        params: [...(request.params ?? [])],
        transform: placedTransform(request.transformMode ?? 1, request.cell, request.rotationIndex),
      });
      const main = spawn({ ...placement.main, cell: mainCell });
      const partner = main === null ? null : spawn({ ...placement.partner, cell: partnerCell });
      if (main === null || partner === null) return;
      draft.link([...draft.links(), { kind: "pair", main, children: [partner] }]);
      result = { main, partner };
    });
    return result;
  }

  /**
   * Attach `children` to `main`, in the order given.
   *
   * The order is the whole content of the relationship for a 小兵出生点: its
   * children are a patrol route, and the file stores them as a list for that
   * reason. Passing no children detaches whatever was attached.
   */
  connect(main: number, children: readonly number[]): boolean {
    return this.transaction(children.length ? `连接 ${children.length} 个` : "解除连接", (draft) => {
      const members = [main, ...children];
      // Every member of a group has to be nameable in the file, and a plain
      // block carries `Ord` 0. Giving one out here is what turns a 计分板 the
      // user placed a minute ago into something a link can point at.
      for (const id of members) {
        const actor = draft.get(id);
        if (!actor) return;
        if (actor.actorId === 0) draft.set(id, { ...actor, actorId: draft.allocateActorId() });
      }
      draft.link(withGroup(draft.links(), main, children));
    });
  }

  /** Drop whatever links these actors take part in, keeping the actors. */
  disconnect(ids: readonly number[]): boolean {
    return this.transaction("解除连接", (draft) => {
      const next = unlinked(draft.links(), new Set(ids));
      if (next !== draft.links()) draft.link([...next]);
    });
  }

  /** What an id is attached to, or null. */
  linkFor(id: number): EditorLink | null {
    return linkOf(this.visibleLinks(), id);
  }

  get links(): readonly EditorLink[] { return this.visibleLinks(); }

  /**
   * The ids that have to be deleted or copied alongside `ids`.
   *
   * Only a connect partner: it has no menu entry, so an exit portal left behind
   * by itself is a record the game spawns and can never reach. A group child is
   * an ordinary item and stays where it is.
   */
  pairPartners(ids: Iterable<number>): number[] {
    return pairPartnersOf(this.visibleLinks(), ids);
  }

  /**
   * Put a group of actors down as one operation.
   *
   * A fill and a paste are the same act at different scales, and both have to
   * be a single entry in the undo stack: a region dragged out in one gesture is
   * one thing the user will want back in one press.
   */
  placeAll(actors: readonly NewActor[], label: string): number[] {
    const placed: number[] = [];
    this.transaction(label, (draft) => {
      for (const actor of actors) {
        const id = this.put(draft, actor);
        if (id !== null) placed.push(id);
      }
    });
    return placed;
  }

  // 中文：按笔刷放置，处理覆盖、空隙策略与配对移除。
  /**
   * Put one item into every cell covered by a placement brush.
   *
   * Brush cells are clamped and deduplicated before the transaction. In gaps
   * mode an occupied grid cell is left alone. Replacing a linked actor also
   * removes the link in the same transaction; a pair's other half is removed
   * with it because neither half is a valid standalone item.
   */
  placeBrush(
    cells: readonly Cell[],
    request: Omit<PlacementRequest, "cell">,
    policy: PlaceBrushPolicy = "replace",
  ): number[] {
    const uniqueCells: Cell[] = [];
    const seen = new Set<number>();
    for (const input of cells) {
      const cell = clampCell(input, this.grid);
      const key = cellKey(cell);
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueCells.push(cell);
    }

    const actors = uniqueCells.map((cell): NewActor => ({
      itemId: request.itemId,
      actorId: 0,
      color: request.color === null ? null : linearRgb(request.color),
      params: [...(request.params ?? [])],
      transform: placedTransform(request.transformMode ?? 1, cell, request.rotationIndex),
    }));
    const candidates = actors.map((actor) => ({
      ...actor,
      transform: clampToGrid(this.persistentTransformOf({ ...actor, id: -1 }), this.grid),
    }));

    const doomed = new Set<number>();
    if (policy === "replace") {
      for (let index = 0; index < uniqueCells.length; index += 1) {
        const occupant = this.occupantAt(uniqueCells[index]);
        if (occupant === null) continue;
        const current = this.actor(occupant);
        if (!current || !actorsEqual(current, { ...candidates[index], id: occupant })) doomed.add(occupant);
      }
      for (const partner of this.pairPartners(doomed)) doomed.add(partner);
    }

    const placed: number[] = [];
    this.transaction(uniqueCells.length > 1 ? `笔刷放置 ${uniqueCells.length} 个` : "笔刷放置", (draft) => {
      if (doomed.size > 0) {
        for (const id of doomed) draft.set(id, id < 0 ? undefined : null);
        const next = withoutActors(draft.links(), doomed);
        if (next !== draft.links()) draft.link([...next]);
        this.pruneSelection();
      }
      actors.forEach((actor, index) => {
        if (policy === "gaps" && this.occupantAt(uniqueCells[index]) !== null) return;
        const id = this.put(draft, actor);
        if (id !== null) placed.push(id);
      });
    });
    return placed;
  }

  // 中文：用同一物品填充盒子，调用方需先裁剪到地图内。
  /** Fill a box with one item. The caller has already clipped it to the map. */
  fill(box: CellBox, request: Omit<PlacementRequest, "cell">, mode: FillMode = "solid"): number[] {
    const actors: NewActor[] = [];
    forEachCell(box, (cell) => {
      if (mode === "shell" && !onBoxShell(box, cell)) return;
      if (mode === "gaps" && this.occupantAt(cell) !== null) return;
      actors.push({
        itemId: request.itemId,
        actorId: 0,
        color: request.color === null ? null : linearRgb(request.color),
        params: [...(request.params ?? [])],
        transform: placedTransform(request.transformMode ?? 1, cell, request.rotationIndex),
      });
    });
    return this.placeAll(actors, `区域放置 ${actors.length} 个`);
  }

  /**
   * Every actor inside a box, whichever way it is placed.
   *
   * Two walks, because either one can be the small one: a region dragged out by
   * hand is a few hundred indexed cells against a large map, while a region
   * that covers the map is cheaper as one pass over occupied cells and free
   * cell buckets. Both paths avoid decoding actors merely to locate them.
   */
  idsInRegion(box: CellBox): number[] {
    const found: number[] = [];
    if (boxVolume(box) <= this.occupancy.size + this.freeIds.size) {
      forEachCell(box, (cell) => {
        const id = this.occupantAt(cell);
        if (id !== null) found.push(id);
        const key = indexedCellKey(cell);
        if (key === null) return;
        const bucket = this.freeCellIndex.get(key);
        if (bucket) found.push(...bucket.ids);
      });
    } else {
      this.occupancy.forEach((id, cell) => {
        if (boxContains(box, cell)) found.push(id);
      });
      for (const bucket of this.freeCellIndex.values()) {
        if (boxContains(box, bucket.cell)) found.push(...bucket.ids);
      }
    }
    for (const id of this.unindexedFreeIds) {
      const actor = this.actor(id);
      if (actor && boxContains(box, actorCell(actor.transform))) found.push(id);
    }
    return found.sort((a, b) => a - b);
  }

  /**
   * Resumable region query for destructive or bulk actor actions.
   *
   * Small regions walk their cells. Sparse large regions instead walk each
   * indexed actor once, so a 256x256x128 box containing 660k actors has about
   * 660k work units rather than 8.4m. Neither strategy builds or sorts one
   * whole-map candidate array before the edit runner gets a chance to yield.
   */
  regionActorCursor(box: CellBox): RegionActorCursor {
    const cellUnits = boxVolume(box);
    const actorUnits = this.occupancy.size + this.freeIds.size;
    if (cellUnits <= actorUnits) {
      const sizeY = box.max[1] - box.min[1] + 1;
      const sizeZ = box.max[2] - box.min[2] + 1;
      const yz = sizeY * sizeZ;
      let nextIndex = 0;
      return {
        strategy: "cells",
        totalUnits: cellUnits,
        take: (maxUnits) => {
          if (!Number.isSafeInteger(maxUnits) || maxUnits < 0) {
            throw new RangeError("Region cursor batch size must be a non-negative safe integer");
          }
          const end = Math.min(cellUnits, nextIndex + maxUnits);
          const cells: Cell[] = [];
          for (; nextIndex < end; nextIndex += 1) {
            const x = Math.floor(nextIndex / yz);
            const remainder = nextIndex - x * yz;
            const y = Math.floor(remainder / sizeZ);
            const z = remainder - y * sizeZ;
            cells.push([box.min[0] + x, box.min[1] + y, box.min[2] + z]);
          }
          return this.idsInCells(cells);
        },
      };
    }

    const occupancyCursor = this.occupancy.cursor();
    const bucketIterator = this.freeCellIndex.values();
    const unindexedIterator = this.unindexedFreeIds.values();
    const freeUnits = this.freeIds.size;
    const totalUnits = occupancyCursor.totalUnits + freeUnits;
    let consumedUnits = 0;
    let consumedOccupancy = 0;
    let consumedFree = 0;
    let currentBucket: FreeCellBucket | null = null;
    let currentFreeIds: Iterator<number> | null = null;
    let bucketsDone = false;

    const inBox = (x: number, y: number, z: number): boolean => (
      x >= box.min[0] && x <= box.max[0]
      && y >= box.min[1] && y <= box.max[1]
      && z >= box.min[2] && z <= box.max[2]
    );
    const nextFree = (): { id: number; cell: Cell } | null => {
      while (!bucketsDone) {
        if (currentBucket && currentFreeIds) {
          const nextId = currentFreeIds.next();
          if (!nextId.done) return { id: nextId.value, cell: currentBucket.cell };
          currentBucket = null;
          currentFreeIds = null;
        }
        const nextBucket = bucketIterator.next();
        if (nextBucket.done) {
          bucketsDone = true;
          break;
        }
        currentBucket = nextBucket.value;
        currentFreeIds = currentBucket.ids.values();
      }
      while (true) {
        const nextId = unindexedIterator.next();
        if (nextId.done) return null;
        const actor = this.actor(nextId.value);
        if (actor) return { id: nextId.value, cell: actorCell(actor.transform) };
      }
    };

    return {
      strategy: "actors",
      totalUnits,
      take: (maxUnits) => {
        if (!Number.isSafeInteger(maxUnits) || maxUnits < 0) {
          throw new RangeError("Region cursor batch size must be a non-negative safe integer");
        }
        const requested = Math.min(maxUnits, totalUnits - consumedUnits);
        let remaining = requested;
        const found: number[] = [];
        if (remaining > 0 && consumedOccupancy < occupancyCursor.totalUnits) {
          const units = Math.min(remaining, occupancyCursor.totalUnits - consumedOccupancy);
          occupancyCursor.take(units, (id, x, y, z) => {
            if (inBox(x, y, z)) found.push(id);
          });
          consumedOccupancy += units;
          remaining -= units;
        }
        if (remaining > 0 && consumedFree < freeUnits) {
          const units = Math.min(remaining, freeUnits - consumedFree);
          let walked = 0;
          while (walked < units) {
            const next = nextFree();
            if (!next) break;
            walked += 1;
            if (inBox(next.cell[0], next.cell[1], next.cell[2])) found.push(next.id);
          }
          // Erase may remove future pair partners from the live iterators. They
          // remain logical snapshot units even though there is nothing to emit.
          consumedFree += units;
          remaining -= units;
        }
        consumedUnits += requested;
        return found.sort((a, b) => a - b);
      },
    };
  }

  /**
   * Every actor touched by an arbitrary set of brush cells.
   *
   * Grid occupants come from the single-owner occupancy index; free actors come
   * from a numeric multi-owner cell bucket. `exactIds` lets a raycast's precise
   * actor hit win as well, even when its rounded cell is outside the footprint.
   * A point brush may set `exactOnly` when its preview names that actor alone.
   */
  idsInCells(
    cells: readonly Cell[],
    exactIds: number | Iterable<number> | null = null,
    exactOnly = false,
  ): number[] {
    const forced = typeof exactIds === "number" ? [exactIds] : exactIds ?? [];
    if (exactOnly) {
      return [...new Set(forced)]
        .filter((id) => this.actor(id) !== null)
        .sort((a, b) => a - b);
    }
    const found = new Set<number>();
    let hasUnindexedCell = false;
    for (const cell of cells) {
      const id = this.occupantAt(cell);
      if (id !== null) found.add(id);
      const key = indexedCellKey(cell);
      if (key === null) {
        hasUnindexedCell = true;
        continue;
      }
      const bucket = this.freeCellIndex.get(key);
      if (bucket) for (const freeId of bucket.ids) found.add(freeId);
    }
    if (hasUnindexedCell) {
      for (const id of this.unindexedFreeIds) {
        const actor = this.actor(id);
        if (actor && cells.some((cell) => cellsEqual(cell, actorCell(actor.transform)))) found.add(id);
      }
    }
    for (const id of forced) if (this.actor(id) !== null) found.add(id);
    return [...found].sort((a, b) => a - b);
  }

  /**
   * Drop a copied group in, anchored wherever the caller worked out.
   *
   * `links` names its members by index into `actors`, which is the only handle
   * a stamp can carry: actor IDs are dropped on copy because they name a
   * relationship inside the file they came from. Fresh ones are handed out
   * here, so a pasted 传送门 is connected to *its own* exit rather than to the
   * one it was copied from.
   */
  paste(actors: readonly NewActor[], links: readonly StampLink[] = []): number[] {
    const linked = new Set<number>();
    for (const link of links) for (const index of [link.main, ...link.children]) linked.add(index);
    const ids: (number | null)[] = new Array(actors.length).fill(null);
    this.transaction(`粘贴 ${actors.length} 个`, (draft) => {
      actors.forEach((actor, index) => {
        ids[index] = this.put(draft, linked.has(index) ? { ...actor, actorId: draft.allocateActorId() } : actor);
      });
      const rebuilt: EditorLink[] = [];
      for (const link of links) {
        const main = ids[link.main];
        const children: number[] = [];
        for (const index of link.children) {
          const child = ids[index];
          if (child === null) break;
          children.push(child);
        }
        if (main === null || children.length === 0) continue;
        if (link.kind === "pair" && children.length !== link.children.length) continue;
        rebuilt.push({ kind: link.kind, main, children });
      }
      if (rebuilt.length) draft.link([...draft.links(), ...rebuilt]);
      const pasted = ids.filter((id): id is number => id !== null);
      if (pasted.length) draft.select(pasted);
    });
    const pasted = ids.filter((id): id is number => id !== null);
    return pasted;
  }

  /**
   * Delete these actors, and the connect partners that cannot outlive them.
   *
   * Deleting one half of a 传送门 and leaving the other is the failure this
   * whole path exists to prevent, so the partner comes too and the label says
   * how many actually went. Links the deletion breaks are pruned in the same
   * transaction, which is what keeps them out of the saved file.
   */
  erase(ids: number[], requestedLabel?: string): boolean {
    const doomed = [...ids, ...this.pairPartners(ids)];
    const label = requestedLabel ?? (doomed.length > ids.length
      ? `删除 ${doomed.length} 个（含套件配对件）`
      : doomed.length > 1 ? `删除 ${doomed.length} 个` : "删除");
    return this.transaction(label, (draft) => {
      const removed = new Set<number>();
      for (const id of doomed) {
        if (draft.get(id) === null) continue;
        draft.set(id, id < 0 ? undefined : null);
        removed.add(id);
      }
      const next = withoutActors(draft.links(), removed);
      // Identity, not length: a group that lost one child keeps its entry.
      if (next !== draft.links()) draft.link([...next]);
      // Inside the body so the selection the command remembers is the pruned
      // one; a redo must not put ids back that no longer resolve.
      this.pruneSelection();
    });
  }

  /**
   * Set an item's gameplay values on these actors.
   *
   * The whole array at once rather than one index, because the file stores it
   * as one array and the panel edits it as one form -- and because a partial
   * write would need to know how long the array is supposed to be, which is a
   * property of the item rather than of the actor.
   */
  setParams(ids: readonly number[], params: readonly number[]): boolean {
    return this.transaction(ids.length > 1 ? `设置参数 ${ids.length} 个` : "设置参数", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        // Skipped rather than rewritten: the panel fires on every keystroke and
        // on every click of a switch that is already on, and an undo stack full
        // of steps that change nothing is worse than useless.
        if (actor && !paramsEqual(actor.params, params)) draft.set(id, { ...actor, params: [...params] });
      }
    });
  }

  paint(ids: number[], color: [number, number, number]): boolean {
    const dye = linearRgb(color);
    const paintable = ids.filter((id) => {
      const actor = this.actor(id);
      return actor !== null && (this.paintableItemIds === null || this.paintableItemIds.has(actor.itemId));
    });
    return this.transaction(paintable.length > 1 ? `涂装 ${paintable.length} 个` : "涂装", (draft) => {
      for (const id of paintable) {
        const actor = draft.get(id);
        if (actor && !colorsEqual(actor.color, dye)) draft.set(id, { ...actor, color: [...dye] });
      }
    });
  }

  updateActors(
    ids: readonly number[],
    changes: {
      color?: [number, number, number];
      rotationIndex?: number;
      params?: readonly number[];
      itemId?: number;
      /**
       * A whole transform, or one derived from the actor it lands on.
       *
       * The function form exists because a free transform is a pose, not a
       * property: setting several plates to the same absolute location would
       * stack them, so a caller that moves or resizes a set has to read each
       * actor's own pose to produce the next one. One transaction either way.
       */
      transform?: EditorTransform | ((actor: EditorActor) => EditorTransform | null);
    },
  ): boolean {
    if (changes.itemId === MOSA_SETTINGS_ITEM_ID) return false;
    const dye = changes.color === undefined ? undefined : linearRgb(changes.color);
    return this.transaction(ids.length > 1 ? `更新 ${ids.length} 个物件` : "更新物件", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (!actor) continue;
        let next = { ...actor };
        if (dye !== undefined) next = { ...next, color: [...dye] };
        if (changes.params !== undefined) next = { ...next, params: [...changes.params] };
        if (changes.itemId !== undefined) next = { ...next, itemId: changes.itemId };
        if (changes.rotationIndex !== undefined) {
          // A compact record stores the quarter turn as an index; a free one
          // stores a rotator, so the same request has to be spelled as yaw.
          // Ignoring it for mode 2 used to report success and change nothing.
          const persistent = this.persistentTransformOf(next);
          next = {
            ...next,
            transform: persistent.mode === 2
              ? { ...persistent, rotation: [persistent.rotation[0], (changes.rotationIndex & 3) * 90, persistent.rotation[2]] }
              : persistent.mode === 1
                ? { ...persistent, rotationIndex: changes.rotationIndex & 3 }
                : persistent,
          };
        }
        if (changes.transform !== undefined) {
          const requested = typeof changes.transform === "function" ? changes.transform(next) : changes.transform;
          if (requested !== null) {
            next = { ...next, transform: transformForMode(requested, this.transformModeOf(next)) };
          }
        }
        draft.set(id, next);
      }
    });
  }

  setItem(ids: number[], itemId: number): boolean {
    if (itemId === MOSA_SETTINGS_ITEM_ID) return false;
    return this.transaction("更换物件", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor && actor.itemId !== MOSA_SETTINGS_ITEM_ID) {
          const changed = { ...actor, itemId };
          draft.set(id, { ...changed, transform: clampToGrid(this.persistentTransformOf(changed), this.grid) });
        }
      }
    });
  }

  /** Complete native parameter array for the 推塔射击 settings singleton. */
  mosaSettingsParams(): number[] | null {
    const actors = this.mosaSettingsActors();
    if (actors.length > 1) throw new Error("地图包含多个 ItemID 999 模块设置记录，无法确定应编辑哪一个");
    return actors.length === 1 ? [...actors[0].params] : null;
  }

  /** Update the singleton, creating its hidden native actor on the first apply. */
  setMosaSettingsParams(params: readonly number[]): boolean {
    const actors = this.mosaSettingsActors();
    if (actors.length > 1) throw new Error("地图包含多个 ItemID 999 模块设置记录，无法安全保存");
    const existing = actors[0] ?? null;
    return this.transaction("设置推塔射击模块", (draft) => {
      if (existing) {
        if (!paramsEqual(existing.params, params)) draft.set(existing.id, { ...existing, params: [...params] });
        return;
      }
      draft.create({
        itemId: MOSA_SETTINGS_ITEM_ID,
        actorId: 0,
        color: null,
        params: [...params],
        transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
      });
    });
  }

  /** Current live settings records, including malformed duplicates. */
  private mosaSettingsActors(): EditorActor[] {
    const actors: EditorActor[] = [];
    const seen = new Set<number>();
    const append = (actor: EditorActor | null): void => {
      if (actor?.itemId !== MOSA_SETTINGS_ITEM_ID || seen.has(actor.id)) return;
      seen.add(actor.id);
      actors.push(actor);
    };
    for (const id of this.sourceMosaSettingsIds) append(this.actor(id));
    for (const actor of this.overrides.values()) append(actor);
    for (const actor of this.added.values()) append(actor);
    return actors;
  }

  // 中文：按网格步长移动选区，处理紧凑记录与边界限制。
  /**
   * Shift by a grid-cell delta, including hundredth-cell transformer steps.
   * Compact records require an already-quantised integer delta; all-free
   * selections keep hundredths and share one exact centimetre boundary clamp.
   */
  move(ids: number[], delta: Cell): boolean {
    if (!delta.every(Number.isFinite) || delta.every((axis) => axis === 0)) return false;

    const seen = new Set<number>();
    const actors: Array<{ id: number; actor: EditorActor; transform: EditorTransform; cell: Cell }> = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const actor = this.editableActor(id);
      if (!actor) continue;
      const transform = this.persistentTransformOf(actor);
      actors.push({ id, actor, transform, cell: actorCell(transform) });
    }
    if (actors.length === 0) return false;

    const compactSelection = actors.some(({ transform }) => transform.mode === 1);
    // The caller must make compact quantisation explicit so the UI can report
    // the actual step. Silently changing a displayed 0.50 into one cell here
    // would keep the file valid while lying about what the shortcut did.
    if (compactSelection && delta.some((axis) => !Number.isInteger(axis))) return false;
    const requested = compactSelection
      ? [...delta] as Cell
      : delta.map((axis) => Math.round(axis * 100) / 100) as Cell;
    if (requested.every((axis) => axis === 0)) return false;

    const limits: Cell = [this.grid.x, this.grid.y, this.grid.z];
    const effective: Cell = [...requested];
    if (compactSelection) {
      // Clamp one shared integer delta against the selection bounds. Clamping
      // each actor independently folds a dense selection onto the map edge.
      const min: Cell = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
      const max: Cell = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
      for (const { cell } of actors) {
        for (let axis = 0; axis < 3; axis += 1) {
          min[axis] = Math.min(min[axis], cell[axis]);
          max[axis] = Math.max(max[axis], cell[axis]);
        }
      }
      for (let axis = 0; axis < 3; axis += 1) {
        const lower = 0 - min[axis];
        const upper = limits[axis] - 1 - max[axis];
        if (lower > upper) return false;
        effective[axis] = Math.min(upper, Math.max(lower, effective[axis]));
      }
    } else {
      // Free records have centimetre locations and can move inside a boundary
      // cell without leaving it. Derive one shared integer-centimetre interval
      // from their exact anchors rather than clamping from rounded actorCell.
      const lowerAnchor = [0, 0, -50] as const;
      const upperAnchor = [limits[0] * 100, limits[1] * 100, limits[2] * 100 - 50] as const;
      for (let axis = 0; axis < 3; axis += 1) {
        let lowerCentimetres = Number.NEGATIVE_INFINITY;
        let upperCentimetres = Number.POSITIVE_INFINITY;
        for (const { transform } of actors) {
          const location = actorLocation(transform)[axis];
          lowerCentimetres = Math.max(lowerCentimetres, Math.ceil(lowerAnchor[axis] - location));
          // The upper anchor is exclusive. `ceil(distance) - 1` is the largest
          // whole-centimetre delta that remains strictly below it.
          upperCentimetres = Math.min(
            upperCentimetres,
            Math.ceil(upperAnchor[axis] - location) - 1,
          );
        }
        if (lowerCentimetres > upperCentimetres) return false;
        const requestedCentimetres = Math.round(requested[axis] * 100);
        effective[axis] = Math.min(
          upperCentimetres,
          Math.max(lowerCentimetres, requestedCentimetres),
        ) / 100;
      }
    }
    if (effective.every((axis) => axis === 0)) return false;

    const movingIds = new Set(actors.map(({ id }) => id));
    const compactTargets = new Set<number>();
    const planned = actors.map(({ id, actor, transform }) => ({
      id,
      actor,
      transform: transform.mode === 1
        ? normalizeTransform(translateTransform(transform, effective))
        : translateTransform(transform, effective),
    }));
    if (planned.some(({ transform }) => !withinGrid(actorCell(transform), this.grid))) return false;
    for (const { transform } of planned) {
      if (transform.mode !== 1) continue;
      const key = cellKey(transform.cell);
      if (compactTargets.has(key)) return false;
      compactTargets.add(key);
      const occupant = this.occupantAt(transform.cell);
      if (occupant !== null && !movingIds.has(occupant)) return false;
    }

    return this.transaction(planned.length > 1 ? `移动 ${planned.length} 个` : "移动", (draft) => {
      for (const { id, actor, transform } of planned) draft.set(id, { ...actor, transform });
    });
  }

  moveTo(id: number, cell: Cell): boolean {
    const actor = this.editableActor(id);
    if (!actor) return false;
    const current = actorCell(this.persistentTransformOf(actor));
    return this.move([id], [cell[0] - current[0], cell[1] - current[1], cell[2] - current[2]]);
  }

  /** Turn a selection about its own footprint centre, a quarter at a time. */
  rotate(ids: number[], quarterTurns: number): boolean {
    const editableIds = ids.filter((id) => !this.reservedProjectedIds.has(id));
    if (editableIds.some((id) => {
      const actor = this.editableActor(id);
      return actor !== null && this.transformModeOf(actor) === 3;
    })) return false;
    const pivot = this.pivotOf(editableIds);
    if (!pivot) return false;
    return this.transaction(editableIds.length > 1 ? `旋转 ${editableIds.length} 个` : "旋转", (draft) => {
      for (const id of editableIds) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: clampToGrid(rotateTransform(this.persistentTransformOf(actor), quarterTurns, pivot), this.grid) });
      }
    });
  }

  /** Reflect the selected actors' cell layout inside its own bounding box. */
  flip(ids: number[], axis: TransformAxis): boolean {
    const valid = ids.flatMap((id) => {
      const actor = this.editableActor(id);
      if (!actor) return [];
      const transform = this.persistentTransformOf(actor);
      return [{ id, transform, cell: actorCell(transform) }];
    });
    if (valid.length === 0) return false;
    const values = valid.map(({ cell }) => cell[axis]);
    const min = Math.min(...values);
    const max = Math.max(...values);
    if (min === max) return false;
    const label = ["左右翻转", "前后翻转", "上下翻转"][axis];
    const axisSum = min + max;
    const selected = new Set(valid.map(({ id }) => id));
    const planned = valid.map(({ id, transform }) => ({
      id,
      transform: clampToGrid(flipTransformInCells(transform, axis, axisSum), this.grid),
    }));
    // A reflected compact actor still owns exactly one cell. Reject the whole
    // operation before touching history if that cell belongs to anything that
    // is not moving with the selection; partially overwriting the occupancy
    // index would make the untouched actor unreachable to later edits.
    if (planned.some(({ transform }) => {
      if (transform.mode !== 1) return false;
      const occupant = this.occupantAt(transform.cell);
      return occupant !== null && !selected.has(occupant);
    })) return false;
    return this.transaction(valid.length > 1 ? `${label} ${valid.length} 个` : label, (draft) => {
      for (const { id, transform } of planned) {
        const actor = draft.get(id);
        if (!actor) continue;
        draft.set(id, { ...actor, transform });
      }
    });
  }

  /** Mirror one Item 7 slope across world X while keeping its native mode-2 scale positive. */
  mirrorSlopeHorizontal(ids: number[]): boolean {
    if (ids.length !== 1) return false;
    const id = ids[0];
    const actor = this.editableActor(id);
    if (
      !actor
      || actor.itemId !== HORIZONTALLY_MIRRORABLE_SLOPE_ITEM_ID
      || this.transformModeOf(actor) !== 2
    ) return false;
    const transform = this.persistentTransformOf(actor);
    if (transform.mode !== 2) return false;
    return this.transaction("水平翻转斜坡", (draft) => {
      const current = draft.get(id);
      if (current) draft.set(id, { ...current, transform: mirrorSlopeHorizontalTransform(transform) });
    });
  }

  replaceTransform(id: number, transform: EditorTransform): boolean {
    return this.transaction("调整变换", (draft) => {
      const actor = draft.get(id);
      if (actor) draft.set(id, { ...actor, transform: clampToGrid(transformForMode(transform, this.transformModeOf(actor)), this.grid) });
    });
  }

  /* ---------------------------------------------------------------------- *
   * The transformer
   *
   * Three free operations to set against the grid's three: `move` takes grid
   * steps, `rotate` takes quarter turns, and neither can express every value a
   * dragged handle produces. Each of these is one transaction, so a gesture
   * that runs over many frames is collapsed into a single undo step by the
   * group the caller opens around it -- the same contract a stroke keeps.
   * ---------------------------------------------------------------------- */

  /** The point a turn or a scale of this selection works about, in Unreal cm. */
  pivotLocationOf(ids: number[]): Vector3 | null {
    const transforms: EditorTransform[] = [];
    for (const id of ids) {
      const actor = this.actor(id);
      if (actor) transforms.push(this.persistentTransformOf(actor));
    }
    return transformPivot(transforms);
  }

  /** Shift a selection by an Unreal centimetre delta, off the grid if need be. */
  nudge(ids: number[], delta: Vector3): boolean {
    if (delta.every((axis) => axis === 0)) return false;
    return this.transaction(ids.length > 1 ? `微调 ${ids.length} 个` : "微调", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: clampToGrid(offsetTransform(this.persistentTransformOf(actor), delta), this.grid) });
      }
    });
  }

  /**
   * Turn a selection by any angle about its own centre.
   *
   * The rotation arrives as a scene-space quaternion because that is what a
   * ring handle produces; `spinTransform` is where it meets the file's degrees.
   */
  spin(ids: number[], rotation: Quaternion): boolean {
    const editableIds = ids.filter((id) => !this.reservedProjectedIds.has(id));
    if (editableIds.some((id) => {
      const actor = this.editableActor(id);
      return actor !== null && this.transformModeOf(actor) === 3;
    })) return false;
    const pivot = this.pivotLocationOf(editableIds);
    if (!pivot) return false;
    return this.transaction(editableIds.length > 1 ? `旋转 ${editableIds.length} 个` : "旋转", (draft) => {
      for (const id of editableIds) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: clampToGrid(spinTransform(this.persistentTransformOf(actor), rotation, pivot), this.grid) });
      }
    });
  }

  /** Scale a selection about its own centre, by a factor per Unreal axis. */
  rescale(ids: number[], factor: Vector3): boolean {
    const editableIds = ids.filter((id) => !this.reservedProjectedIds.has(id));
    if (editableIds.some((id) => {
      const actor = this.editableActor(id);
      return actor !== null && this.transformModeOf(actor) === 1;
    })) return false;
    const pivot = this.pivotLocationOf(editableIds);
    if (!pivot) return false;
    if (factor.every((axis) => axis === 1)) return false;
    return this.transaction(editableIds.length > 1 ? `缩放 ${editableIds.length} 个` : "缩放", (draft) => {
      for (const id of editableIds) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: clampToGrid(scaleTransformAbout(this.persistentTransformOf(actor), factor, pivot), this.grid) });
      }
    });
  }

  /**
   * Copy a selection one step away, and select the copies.
   *
   * A connect partner comes along whether it was selected or not, and the copy
   * gets a connection of its own: duplicating a 传送门 entrance without its
   * exit would leave a portal nothing comes out of, and duplicating both
   * without re-linking would leave two entrances pointing at one exit.
   */
  duplicate(ids: number[], delta: Cell): number[] {
    const whole = [...ids, ...this.pairPartners(ids)];
    const sources: EditorActor[] = [];
    for (const id of whole) {
      const actor = this.editableActor(id);
      if (actor) sources.push(actor);
    }
    const indexById = new Map(sources.map((actor, index) => [actor.id, index]));
    // Rebuilt in copy indices first, exactly as a paste does: the ids the
    // copies get do not exist until the transaction runs.
    const wanted: StampLink[] = [];
    for (const link of this.linkList) {
      if (link.kind === "orphan") continue;
      const main = indexById.get(link.main);
      if (main === undefined) continue;
      const children: number[] = [];
      for (const child of link.children) {
        const index = indexById.get(child);
        if (index === undefined) break;
        children.push(index);
      }
      if (children.length === 0) continue;
      if (link.kind === "pair" && children.length !== link.children.length) continue;
      wanted.push({ kind: link.kind, main, children });
    }
    const linked = new Set<number>();
    for (const link of wanted) for (const index of [link.main, ...link.children]) linked.add(index);

    const ids2: (number | null)[] = new Array(sources.length).fill(null);
    this.transaction(`复制 ${sources.length} 个`, (draft) => {
      sources.forEach((actor, index) => {
        ids2[index] = this.put(draft, {
          itemId: actor.itemId,
          actorId: linked.has(index) ? draft.allocateActorId() : 0,
          color: actor.color === null ? null : [...actor.color],
          params: [...actor.params],
          transform: translateTransform(actor.transform, delta),
        });
      });
      const rebuilt: EditorLink[] = [];
      for (const link of wanted) {
        const main = ids2[link.main];
        const children: number[] = [];
        for (const index of link.children) {
          const child = ids2[index];
          if (child === null) break;
          children.push(child);
        }
        if (main === null || children.length === 0) continue;
        if (link.kind === "pair" && children.length !== link.children.length) continue;
        rebuilt.push({ kind: link.kind, main, children });
      }
      if (rebuilt.length) draft.link([...draft.links(), ...rebuilt]);
      const copies = ids2.filter((id): id is number => id !== null);
      if (copies.length) draft.select(copies);
    });
    const copies = ids2.filter((id): id is number => id !== null);
    return copies;
  }

  /**
   * Stage the map-wide settings, as a whole rather than as a merge.
   *
   * The caller passes what differs from the file's own header, not what the
   * user last touched: a field changed and put back has to leave *nothing*
   * staged, because `dirty` is what lights the save button and offers to throw
   * the session away, and "the settings differ" has to mean the file would
   * actually come out different. Merging would keep a no-op field for ever.
   *
   * It takes no undo step of its own. The stack is a list of what happened to
   * blocks, and a header field is not an operation on the map so much as a
   * property of it -- the settings dialog resets them as a set instead.
   */
  setHeader(patch: MapHeaderPatch): void {
    const fields = ["gameMode", "mapName", "mapSize", "skyLevelNameIndex", "groundNameIndex"] as const;
    if (fields.every((field) => this.headerPatch[field] === patch[field])) return;
    this.headerPatch = { ...patch };
    this.persistentSequence += 1;
    this.version += 1;
    this.enqueueDelta({ headerChanged: true }, { header: true });
  }

  /** The rounded centre of a group's footprint, which is what a turn spins about. */
  pivotOf(ids: number[]): Cell | null {
    let count = 0;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    for (const id of ids) {
      const actor = this.actor(id);
      if (!actor) continue;
      const cell = actorCell(this.persistentTransformOf(actor));
      sumX += cell[0];
      sumY += cell[1];
      sumZ += cell[2];
      count += 1;
    }
    if (count === 0) return null;
    return [Math.round(sumX / count), Math.round(sumY / count), Math.round(sumZ / count)];
  }

  /* ---------------------------------------------------------------------- *
   * What the renderer and the writer need
   * ---------------------------------------------------------------------- */

  /** Source records the base batch must stop drawing: deleted or superseded. */
  hiddenSourceIndices(): number[] {
    return [...this.overrides.keys()];
  }

  /** Actors the overlay batch draws: everything edited or newly placed. */
  overlayActors(): EditorActor[] {
    const actors: EditorActor[] = [];
    for (const value of this.overrides.values()) {
      if (value !== null && value.itemId !== MOSA_SETTINGS_ITEM_ID) actors.push(value);
    }
    for (const value of this.added.values()) {
      if (value.itemId !== MOSA_SETTINGS_ITEM_ID) actors.push(value);
    }
    for (const { actor } of this.projectedActors.values()) {
      if (actor.itemId !== MOSA_SETTINGS_ITEM_ID) actors.push(actor);
    }
    return actors;
  }

  /**
   * Every actor the saved file would hold, in the order the writer emits them.
   *
   * Kept source records first, in file order, then the added ones in the order
   * they were placed -- the same walk `plan()` does, which is what makes this a
   * usable prediction of the file rather than a second opinion about it.
   */
  savedActors(): EditorActor[] {
    const actors: EditorActor[] = [];
    for (let index = 0; index < this.source.count; index += 1) {
      const actor = this.actor(index);
      if (actor) actors.push(actor);
    }
    for (const actor of this.added.values()) actors.push(actor);
    return actors;
  }

  counts(): EditCounts {
    return {
      added: this.added.size,
      removed: this.removedSourceCount,
      modified: this.modifiedSourceCount,
      total: this.source.count - this.removedSourceCount + this.added.size,
    };
  }

  get dirty(): boolean {
    if (this.savedContentRevision !== null) return this.contentRevision !== this.savedContentRevision;
    if (this.added.size > 0) return true;
    if (Object.keys(this.headerPatch).length > 0) return true;
    return this.removedSourceCount > 0 || this.modifiedSourceCount > 0;
  }

  /**
   * Mark a successfully written snapshot as the file's newest known content.
   *
   * `revision` is supplied by the caller because the write is asynchronous: if
   * more edits land while it is in flight, the older snapshot becomes the
   * checkpoint while the current state correctly remains dirty.
   */
  markSaved(revision: string): boolean {
    if (this.savedContentRevision === revision) return false;
    this.savedContentRevision = revision;
    return true;
  }

  /**
   * The edits, in the writer's terms.
   *
   * `itemParams` supplies the floats an added actor's record carries after its
   * dye. It is passed in rather than held because the model is rebuilt on every
   * compile while the item catalog loads once, asynchronously, and may still be
   * on its way when a map opens; reading it at save time is the only moment
   * both are certain to exist.
   *
   * `excludedActorIds` names actors that exist only to project another authoring
   * domain into the editor viewport. They are omitted from every part of the
   * plan so the caller can persist that domain separately without exporting the
   * projected actors twice. The IDs are editor IDs (source indices or negative
   * IDs returned by placement), not the positive `Ord` values stored in links.
   */
  // 中文：生成写盘计划，区分删除、新增与编辑。
  plan(itemParams?: ItemParamTable, excludedActorIds?: ReadonlySet<number>): EditPlan {
    const deleted: number[] = [];
    const edited: ActorEditSpec[] = [];
    for (const [id, value] of this.overrides) {
      if (excludedActorIds?.has(id)) continue;
      if (value === null) {
        deleted.push(id);
        continue;
      }
      const spec = actorEditSpec(value, this.source.at(id));
      if (spec) edited.push(spec);
    }
    const plan: EditPlan = {
      deleted: deleted.sort((a, b) => a - b),
      edited,
      added: [...this.added.values()]
        .filter((actor) => !excludedActorIds?.has(actor.id))
        .map((actor) => actorSpec(actor, itemParams?.[actor.itemId])),
      // Always, not only when something is connected: a deletion can have taken
      // an endpoint with it, and "keep the source's maps" would then write a
      // link to an actor that is no longer in the file.
      links: toMapLinks(this.linkList, (id) => excludedActorIds?.has(id) ? undefined : this.actor(id)?.actorId),
    };
    if (Object.keys(this.headerPatch).length > 0) plan.header = { ...this.headerPatch };
    return plan;
  }
}
