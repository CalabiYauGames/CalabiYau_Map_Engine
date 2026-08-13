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

import { readActorHeader, readActorRecord, UGCA_HEADER_SIZE, UGCA_RECORD_STRIDE } from "../data/ActorRecordReader";
import type { ActorEditSpec, EditPlan, ItemParamTable, MapHeaderPatch } from "../data/compileInWorker";
import type { ActorCustomParams, MapLinks } from "../api/contracts";
import type { MapGrid } from "../data/mapGrid";
import {
  fromMapLinks,
  linkOf,
  pairPartnersOf,
  toMapLinks,
  unlinked,
  withGroup,
  withoutActors,
  type EditorLink,
} from "./links";
import type { StampLink } from "./stamp";
import {
  boxContains,
  boxVolume,
  clampCell,
  cellKey,
  cellsEqual,
  forEachCell,
  onBoxShell,
  type Cell,
  type CellBox,
} from "./cells";
import {
  actorCell,
  actorEditSpec,
  actorFromRecord,
  actorSpec,
  actorsEqual,
  clampToGrid,
  paramsEqual,
  moveTransformTo,
  offsetTransform,
  rotateTransform,
  scaleTransformAbout,
  spinTransform,
  transformPivot,
  translateTransform,
  type EditorActor,
  type EditorTransform,
  type NewActor,
} from "./actors";
import type { Quaternion, Vector3 } from "./transform";

/**
 * How many operations can be taken back.
 *
 * Each entry holds only the actors it touched, so a bulk move of a thousand
 * blocks is one entry a thousand snapshots long while a click is one entry of
 * one. The cap is on entries because that is what a user counts in Ctrl+Z
 * presses.
 */
const UNDO_LIMIT = 200;

/** Lazily decoded view of the compiled scene's actors. */
export class SourceActors {
  private readonly cache = new Map<number, EditorActor>();
  readonly count: number;
  /**
   * Each record's parameters past the dye, by index.
   *
   * From the manifest rather than the `UGCA/2` buffer, which has room for the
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
   * a plain list -- plus the `Ord` each one carries.
   *
   * Read straight out of the artifact rather than through `at`, because this
   * runs over every actor in the map and only needs three fields of each. Only
   * mode 1 records are indexed by cell: a freely placed actor is somewhere
   * inside a cell rather than filling it, and claiming the cell for it would
   * block placements that are perfectly legal. Listing them separately is what
   * lets a region still select and delete them -- there are a few hundred of
   * them in a map with ninety thousand blocks, so a walk is free.
   *
   * `byActorId` is how the file's relationship maps are resolved to editor ids,
   * and `maxActorId` is where fresh ones start. Both come from this walk rather
   * than a second one for the same reason the cells do.
   */
  index(): { cells: Map<number, number>; free: number[]; byActorId: Map<number, number>; maxActorId: number } {
    const view = new DataView(this.buffer);
    const cells = new Map<number, number>();
    const free: number[] = [];
    const byActorId = new Map<number, number>();
    let maxActorId = 0;
    for (let record = 0; record < this.count; record += 1) {
      const offset = UGCA_HEADER_SIZE + record * UGCA_RECORD_STRIDE;
      const actorId = view.getInt32(offset, true);
      if (actorId > 0) {
        // First wins: a duplicate `Ord` is a file that already disagrees with
        // itself, and the alternative is silently re-pointing a link.
        if (!byActorId.has(actorId)) byActorId.set(actorId, record);
        if (actorId > maxActorId) maxActorId = actorId;
      }
      if (view.getUint8(offset + 6) !== 1) {
        free.push(record);
        continue;
      }
      const x = view.getFloat32(offset + 8, true);
      const y = view.getFloat32(offset + 12, true);
      const z = view.getFloat32(offset + 16, true);
      // The compact origin is the cell's bottom centre, so the indices are
      // exact: `-x = cx + 0.5`, `-z = cy + 0.5`, `y = cz`.
      cells.set(cellKey([Math.round(-x - 0.5), Math.round(-z - 0.5), Math.round(y)]), record);
    }
    return { cells, free, byActorId, maxActorId };
  }
}

/** `undefined` means "no entry at all", i.e. pristine source or not yet created. */
type Entry = EditorActor | null | undefined;

interface Snapshot {
  id: number;
  before: Entry;
  after: Entry;
}

interface EditCommand {
  label: string;
  changes: Snapshot[];
  selectionBefore: number[];
  selectionAfter: number[];
  /**
   * The whole link set before and after, rather than a per-link diff.
   *
   * A map has tens of links against tens of thousands of actors -- the biggest
   * sample here has 39 -- so copying the list per undo entry is free, and a
   * relationship is a fact about two actors that a per-actor snapshot has no
   * good place to live in.
   */
  linksBefore: EditorLink[];
  linksAfter: EditorLink[];
}

/** A run of transactions being collected into one entry in the undo stack. */
interface OpenGroup {
  label: string;
  changes: Map<number, Snapshot>;
  selectionBefore: number[];
  linksBefore: EditorLink[];
}

/** The handle a transaction body uses; every write through it is undoable. */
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
}

export interface EditCounts {
  added: number;
  removed: number;
  modified: number;
  /** Actors the saved file would hold. */
  total: number;
}

export interface PlacementRequest {
  cell: Cell;
  itemId: number;
  rotationIndex: number;
  color: [number, number, number] | null;
  /** The item's custom-property values; its defaults unless the caller knows better. */
  params?: readonly number[];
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
export type FillMode = "solid" | "shell" | "gaps";

/**
 * How many cells one region fill may write.
 *
 * Not a technical ceiling but a sanity one: the overlay batch is rebuilt whole
 * on every change, so a fill big enough to matter makes every later click worse
 * for the rest of the session. Twenty thousand covers a full floor of the
 * largest map and still rebuilds in a frame or two.
 */
export const REGION_FILL_LIMIT = 20000;

export class EditorModel {
  readonly source: SourceActors;
  private readonly overrides = new Map<number, EditorActor | null>();
  private readonly added = new Map<number, EditorActor>();
  private readonly occupancy: Map<number, number>;
  /** Ids whose transform is free, so nothing else can find them by cell. */
  private readonly freeIds: Set<number>;
  private selected = new Set<number>();
  private readonly undoStack: EditCommand[] = [];
  private readonly redoStack: EditCommand[] = [];
  /** Set while a gesture is collecting its edits into one undoable step. */
  private group: OpenGroup | null = null;
  private nextId = -1;
  /** Bumped by every mutation, so views can redraw on identity alone. */
  private version = 0;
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

  constructor(
    actorBuffer: ArrayBuffer,
    private grid: MapGrid,
    links: MapLinks = { pairs: [], groups: [] },
    customParams: readonly ActorCustomParams[] = [],
  ) {
    this.source = new SourceActors(actorBuffer, customParams);
    const index = this.source.index();
    this.occupancy = index.cells;
    this.freeIds = new Set(index.free);
    this.nextActorId = index.maxActorId + 1;
    const resolved = fromMapLinks(links, (actorId) => index.byActorId.get(actorId));
    this.linkList = resolved.links;
    this.droppedLinkCount = resolved.dropped;
  }

  get revision(): number { return this.version; }
  get selection(): number[] { return [...this.selected]; }
  get selectionSize(): number { return this.selected.size; }
  /** The buildable volume this model clamps into. */
  get bounds(): MapGrid { return this.grid; }
  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }
  get undoLabel(): string | null { return this.undoStack[this.undoStack.length - 1]?.label ?? null; }
  get redoLabel(): string | null { return this.redoStack[this.redoStack.length - 1]?.label ?? null; }
  get header(): MapHeaderPatch { return { ...this.headerPatch }; }

  setGrid(grid: MapGrid): void { this.grid = grid; }

  /** The actor behind an id, or null when it is deleted or never existed. */
  actor(id: number): EditorActor | null {
    if (id < 0) return this.added.get(id) ?? null;
    if (this.overrides.has(id)) return this.overrides.get(id) as EditorActor | null;
    return id >= 0 && id < this.source.count ? this.source.at(id) : null;
  }

  isSelected(id: number): boolean { return this.selected.has(id); }

  /** The id occupying a cell, or null when it is free. */
  occupantAt(cell: Cell): number | null {
    const id = this.occupancy.get(cellKey(cell));
    if (id === undefined) return null;
    const actor = this.actor(id);
    return actor && actor.transform.mode === 1 && cellsEqual(actor.transform.cell, cell) ? id : null;
  }

  /* ---------------------------------------------------------------------- *
   * Transactions
   * ---------------------------------------------------------------------- */

  private entry(id: number): Entry {
    if (id < 0) return this.added.has(id) ? this.added.get(id) : undefined;
    return this.overrides.has(id) ? this.overrides.get(id) : undefined;
  }

  private write(id: number, value: Entry): void {
    const previous = this.actor(id);
    if (id < 0) {
      if (value === undefined || value === null) this.added.delete(id);
      else this.added.set(id, value);
    } else if (value === undefined) {
      this.overrides.delete(id);
    } else {
      this.overrides.set(id, value);
    }
    // Occupancy follows the resolved actor, so it stays right through an undo
    // that puts a source actor back exactly as the file had it.
    if (previous?.transform.mode === 1) {
      const key = cellKey(previous.transform.cell);
      if (this.occupancy.get(key) === id) this.occupancy.delete(key);
    }
    const next = this.actor(id);
    if (next?.transform.mode === 1) this.occupancy.set(cellKey(next.transform.cell), id);
    // The free list is the other half of the same bookkeeping: an actor with no
    // cell of its own is unreachable by cell, so a region query walks this
    // instead. An edit that promotes an actor to a free transform moves it from
    // one index to the other here rather than anywhere else.
    if (next && next.transform.mode !== 1) this.freeIds.add(id);
    else this.freeIds.delete(id);
  }

  private sameEntry(a: Entry, b: Entry): boolean {
    if (a === undefined || b === undefined) return a === b;
    if (a === null || b === null) return a === b;
    return actorsEqual(a, b);
  }

  /**
   * Run `body`, recording enough to take it back.
   *
   * Returns whether anything actually changed: a click that lands on an
   * occupied cell with the same block already in it should not consume an undo
   * step, and neither should a drag that ends where it started.
   */
  transaction(label: string, body: (draft: EditDraft) => void): boolean {
    const snapshots = new Map<number, Snapshot>();
    const remember = (id: number): void => {
      if (!snapshots.has(id)) snapshots.set(id, { id, before: this.entry(id), after: undefined });
    };
    const draft: EditDraft = {
      get: (id) => this.actor(id),
      set: (id, actor) => {
        remember(id);
        this.write(id, actor === null || actor === undefined ? actor : { ...actor, id, transform: clampToGrid(actor.transform, this.grid) });
      },
      create: (actor) => {
        const id = this.nextId;
        this.nextId -= 1;
        remember(id);
        this.write(id, { ...actor, id, transform: clampToGrid(actor.transform, this.grid) });
        return id;
      },
      link: (next) => { this.linkList = next; },
      links: () => this.linkList,
      allocateActorId: () => this.allocateActorId(),
    };
    const selectionBefore = [...this.selected];
    const linksBefore = this.linkList;
    body(draft);
    const changes = [...snapshots.values()]
      .map((snapshot) => ({ ...snapshot, after: this.entry(snapshot.id) }))
      .filter((snapshot) => !this.sameEntry(snapshot.before, snapshot.after));
    const linksChanged = this.linkList !== linksBefore;
    if (changes.length === 0 && !linksChanged) return false;
    this.redoStack.length = 0;
    this.version += 1;
    if (this.group) {
      // Merged rather than pushed: the earliest `before` and the latest `after`
      // of each actor together are exactly the inverse of the whole gesture,
      // however many transactions it took to get there.
      for (const change of changes) {
        const existing = this.group.changes.get(change.id);
        if (existing) existing.after = change.after;
        else this.group.changes.set(change.id, { ...change });
      }
      return true;
    }
    this.remember({
      label,
      changes,
      selectionBefore,
      selectionAfter: [...this.selected],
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

  private remember(command: EditCommand): void {
    this.undoStack.push(command);
    if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
  }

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
    this.group = { label, changes: new Map(), selectionBefore: [...this.selected], linksBefore: this.linkList };
  }

  endGroup(): void {
    const group = this.group;
    this.group = null;
    if (!group) return;
    const changes = [...group.changes.values()].filter((change) => !this.sameEntry(change.before, change.after));
    if (changes.length === 0 && group.linksBefore === this.linkList) return;
    this.remember({
      label: group.label,
      changes,
      selectionBefore: group.selectionBefore,
      selectionAfter: [...this.selected],
      linksBefore: group.linksBefore,
      linksAfter: this.linkList,
    });
  }

  private replay(command: EditCommand, direction: "before" | "after"): void {
    for (const change of command.changes) this.write(change.id, change[direction]);
    this.linkList = direction === "before" ? command.linksBefore : command.linksAfter;
    this.selected = new Set(direction === "before" ? command.selectionBefore : command.selectionAfter);
    this.version += 1;
  }

  undo(): boolean {
    // A gesture still in progress is closed rather than ignored: it has already
    // changed the map, so it is the first thing an undo should take back.
    this.endGroup();
    const command = this.undoStack.pop();
    if (!command) return false;
    this.replay(command, "before");
    this.redoStack.push(command);
    return true;
  }

  redo(): boolean {
    this.endGroup();
    const command = this.redoStack.pop();
    if (!command) return false;
    this.replay(command, "after");
    this.undoStack.push(command);
    return true;
  }

  /* ---------------------------------------------------------------------- *
   * Selection
   * ---------------------------------------------------------------------- */

  select(ids: number[], mode: "replace" | "add" | "toggle" = "replace"): void {
    const next = mode === "replace" ? new Set<number>() : new Set(this.selected);
    for (const id of ids) {
      if (mode === "toggle" && next.has(id)) next.delete(id);
      else next.add(id);
    }
    // Only bump the revision when the set really moved: selection is read on
    // every frame's worth of hover, and an outline rebuild is not free.
    if (next.size === this.selected.size && [...next].every((id) => this.selected.has(id))) return;
    this.selected = next;
    this.version += 1;
  }

  clearSelection(): void { this.select([]); }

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
    if (actor.transform.mode === 1) {
      const occupant = this.occupantAt(actor.transform.cell);
      if (occupant !== null) {
        const current = this.actor(occupant);
        if (current && actorsEqual(current, { ...actor, id: current.id })) return null;
        draft.set(occupant, null);
      }
    }
    return draft.create(actor);
  }

  /** Put an actor in a cell. */
  place(request: PlacementRequest): number | null {
    let placed: number | null = null;
    const occupant = this.occupantAt(request.cell);
    this.transaction(occupant === null ? "放置" : "替换", (draft) => {
      placed = this.put(draft, {
        itemId: request.itemId,
        actorId: 0,
        color: request.color === null ? null : [...request.color],
        params: [...(request.params ?? [])],
        transform: { mode: 1, cell: [...request.cell], rotationIndex: request.rotationIndex & 3 },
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
   * only reason the connect map can name them.
   */
  placePair(placement: PairPlacement): { main: number; partner: number } | null {
    const mainCell = clampCell(placement.main.cell, this.grid);
    const partnerCell = clampCell(placement.partner.cell, this.grid);
    if (cellsEqual(mainCell, partnerCell)) return null;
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
        color: request.color === null ? null : [...request.color],
        params: [...(request.params ?? [])],
        transform: { mode: 1, cell: [...request.cell], rotationIndex: request.rotationIndex & 3 },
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
      if (next.length !== draft.links().length) draft.link(next);
    });
  }

  /** What an id is attached to, or null. */
  linkFor(id: number): EditorLink | null {
    return linkOf(this.linkList, id);
  }

  get links(): readonly EditorLink[] { return this.linkList; }

  /**
   * The ids that have to be deleted or copied alongside `ids`.
   *
   * Only a connect partner: it has no menu entry, so an exit portal left behind
   * by itself is a record the game spawns and can never reach. A group child is
   * an ordinary item and stays where it is.
   */
  pairPartners(ids: Iterable<number>): number[] {
    return pairPartnersOf(this.linkList, ids);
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

  /** Fill a box with one item. The caller has already clipped it to the map. */
  fill(box: CellBox, request: Omit<PlacementRequest, "cell">, mode: FillMode = "solid"): number[] {
    const actors: NewActor[] = [];
    forEachCell(box, (cell) => {
      if (mode === "shell" && !onBoxShell(box, cell)) return;
      if (mode === "gaps" && this.occupantAt(cell) !== null) return;
      actors.push({
        itemId: request.itemId,
        actorId: 0,
        color: request.color === null ? null : [...request.color],
        params: [...(request.params ?? [])],
        transform: { mode: 1, cell, rotationIndex: request.rotationIndex & 3 },
      });
    });
    return this.placeAll(actors, `区域放置 ${actors.length} 个`);
  }

  /**
   * Every actor inside a box, whichever way it is placed.
   *
   * Two walks, because either one can be the small one: a region dragged out by
   * hand is a few hundred cells against a map's ninety thousand blocks, while a
   * region that covers the map is the other way round. Free actors are always
   * walked as a list -- nothing indexes them by cell, because they sit
   * somewhere inside one rather than filling it.
   */
  idsInRegion(box: CellBox): number[] {
    const found: number[] = [];
    if (boxVolume(box) <= this.occupancy.size) {
      forEachCell(box, (cell) => {
        const id = this.occupantAt(cell);
        if (id !== null) found.push(id);
      });
    } else {
      for (const id of this.occupancy.values()) {
        const actor = this.actor(id);
        if (actor?.transform.mode === 1 && boxContains(box, actor.transform.cell)) found.push(id);
      }
    }
    for (const id of this.freeIds) {
      const actor = this.actor(id);
      if (actor && boxContains(box, actorCell(actor.transform))) found.push(id);
    }
    return found.sort((a, b) => a - b);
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
        const children = link.children.map((index) => ids[index]).filter((id): id is number => id !== null);
        if (main === null || children.length === 0) continue;
        if (link.kind === "pair" && children.length !== link.children.length) continue;
        rebuilt.push({ kind: link.kind, main, children });
      }
      if (rebuilt.length) draft.link([...draft.links(), ...rebuilt]);
    });
    const pasted = ids.filter((id): id is number => id !== null);
    if (pasted.length) this.select(pasted);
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
  erase(ids: number[]): boolean {
    const doomed = [...ids, ...this.pairPartners(ids)];
    const label = doomed.length > ids.length
      ? `删除 ${doomed.length} 个（含套件配对件）`
      : doomed.length > 1 ? `删除 ${doomed.length} 个` : "删除";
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
    return this.transaction(ids.length > 1 ? `涂装 ${ids.length} 个` : "涂装", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, color: [...color] });
      }
    });
  }

  setItem(ids: number[], itemId: number): boolean {
    return this.transaction("更换物件", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, itemId });
      }
    });
  }

  move(ids: number[], delta: Cell): boolean {
    if (delta.every((axis) => axis === 0)) return false;
    return this.transaction(ids.length > 1 ? `移动 ${ids.length} 个` : "移动", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: translateTransform(actor.transform, delta) });
      }
    });
  }

  moveTo(id: number, cell: Cell): boolean {
    return this.transaction("移动", (draft) => {
      const actor = draft.get(id);
      if (actor) draft.set(id, { ...actor, transform: moveTransformTo(actor.transform, cell) });
    });
  }

  /** Turn a selection about its own footprint centre, a quarter at a time. */
  rotate(ids: number[], quarterTurns: number): boolean {
    const pivot = this.pivotOf(ids);
    if (!pivot) return false;
    return this.transaction(ids.length > 1 ? `旋转 ${ids.length} 个` : "旋转", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: rotateTransform(actor.transform, quarterTurns, pivot) });
      }
    });
  }

  replaceTransform(id: number, transform: EditorTransform): boolean {
    return this.transaction("调整变换", (draft) => {
      const actor = draft.get(id);
      if (actor) draft.set(id, { ...actor, transform });
    });
  }

  /* ---------------------------------------------------------------------- *
   * The transformer
   *
   * Three free operations to set against the grid's three: `move` takes whole
   * cells, `rotate` takes quarter turns, and neither can express what a dragged
   * handle produces. Each of these is one transaction, so a gesture that runs
   * over many frames is collapsed into a single undo step by the group the
   * caller opens around it -- the same contract a stroke keeps.
   * ---------------------------------------------------------------------- */

  /** The point a turn or a scale of this selection works about, in Unreal cm. */
  pivotLocationOf(ids: number[]): Vector3 | null {
    const transforms: EditorTransform[] = [];
    for (const id of ids) {
      const actor = this.actor(id);
      if (actor) transforms.push(actor.transform);
    }
    return transformPivot(transforms);
  }

  /** Shift a selection by an Unreal centimetre delta, off the grid if need be. */
  nudge(ids: number[], delta: Vector3): boolean {
    if (delta.every((axis) => axis === 0)) return false;
    return this.transaction(ids.length > 1 ? `微调 ${ids.length} 个` : "微调", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: offsetTransform(actor.transform, delta) });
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
    const pivot = this.pivotLocationOf(ids);
    if (!pivot) return false;
    return this.transaction(ids.length > 1 ? `旋转 ${ids.length} 个` : "旋转", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: spinTransform(actor.transform, rotation, pivot) });
      }
    });
  }

  /** Scale a selection about its own centre, by a factor per Unreal axis. */
  rescale(ids: number[], factor: Vector3): boolean {
    const pivot = this.pivotLocationOf(ids);
    if (!pivot) return false;
    if (factor.every((axis) => axis === 1)) return false;
    return this.transaction(ids.length > 1 ? `缩放 ${ids.length} 个` : "缩放", (draft) => {
      for (const id of ids) {
        const actor = draft.get(id);
        if (actor) draft.set(id, { ...actor, transform: scaleTransformAbout(actor.transform, factor, pivot) });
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
      const actor = this.actor(id);
      if (actor) sources.push(actor);
    }
    const indexById = new Map(sources.map((actor, index) => [actor.id, index]));
    // Rebuilt in copy indices first, exactly as a paste does: the ids the
    // copies get do not exist until the transaction runs.
    const wanted: StampLink[] = [];
    for (const link of this.linkList) {
      const main = indexById.get(link.main);
      if (main === undefined) continue;
      const children = link.children
        .map((child) => indexById.get(child))
        .filter((index): index is number => index !== undefined);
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
        const children = link.children.map((index) => ids2[index]).filter((id): id is number => id !== null);
        if (main === null || children.length === 0) continue;
        if (link.kind === "pair" && children.length !== link.children.length) continue;
        rebuilt.push({ kind: link.kind, main, children });
      }
      if (rebuilt.length) draft.link([...draft.links(), ...rebuilt]);
    });
    const copies = ids2.filter((id): id is number => id !== null);
    if (copies.length) this.select(copies);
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
    const before = Object.keys(this.headerPatch).length;
    const after = Object.keys(patch).length;
    if (before === 0 && after === 0) return;
    this.headerPatch = { ...patch };
    this.version += 1;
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
      const cell = actorCell(actor.transform);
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
    for (const value of this.overrides.values()) if (value !== null) actors.push(value);
    for (const value of this.added.values()) actors.push(value);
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
    let removed = 0;
    let modified = 0;
    for (const [id, value] of this.overrides) {
      if (value === null) removed += 1;
      else if (!actorsEqual(value, this.source.at(id))) modified += 1;
    }
    return { added: this.added.size, removed, modified, total: this.source.count - removed + this.added.size };
  }

  get dirty(): boolean {
    if (this.added.size > 0) return true;
    if (Object.keys(this.headerPatch).length > 0) return true;
    const { removed, modified } = this.counts();
    return removed > 0 || modified > 0;
  }

  /**
   * The edits, in the writer's terms.
   *
   * `itemParams` supplies the floats an added actor's record carries after its
   * dye. It is passed in rather than held because the model is rebuilt on every
   * compile while the item catalog loads once, asynchronously, and may still be
   * on its way when a map opens; reading it at save time is the only moment
   * both are certain to exist.
   */
  plan(itemParams?: ItemParamTable): EditPlan {
    const deleted: number[] = [];
    const edited: ActorEditSpec[] = [];
    for (const [id, value] of this.overrides) {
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
      added: [...this.added.values()].map((actor) => actorSpec(actor, itemParams?.[actor.itemId])),
      // Always, not only when something is connected: a deletion can have taken
      // an endpoint with it, and "keep the source's maps" would then write a
      // link to an actor that is no longer in the file.
      links: toMapLinks(this.linkList, (id) => this.actor(id)?.actorId),
    };
    if (Object.keys(this.headerPatch).length > 0) plan.header = { ...this.headerPatch };
    return plan;
  }
}
