// 中文：按字节预算淘汰的撤销历史，命令以 TypedArray 紧凑打包。
import {
  HORIZONTALLY_MIRRORABLE_SLOPE_ITEM_ID,
  type EditorActor,
  type EditorTransform,
} from "./actors";
import type { EditorLink } from "./links";
import { regionSelectionsEqual, type RegionSelection } from "./regionSelection";

export const HISTORY_TOTAL_BUDGET_BYTES = 64 * 1024 * 1024;
export const HISTORY_COMMAND_BUDGET_BYTES = 32 * 1024 * 1024;
export const HISTORY_ENTRY_LIMIT = 200;

// 中文：历史记录的字节与条数限制。
export interface HistoryLimits {
  totalBytes: number;
  commandBytes: number;
  maxEntries: number;
}

export const DEFAULT_HISTORY_LIMITS: HistoryLimits = {
  totalBytes: HISTORY_TOTAL_BUDGET_BYTES,
  commandBytes: HISTORY_COMMAND_BUDGET_BYTES,
  maxEntries: HISTORY_ENTRY_LIMIT,
};

export interface ByteSized {
  readonly byteSize: number;
}

declare const HISTORY_STATE_TOKEN: unique symbol;

/**
 * Identity of one retained history state.
 *
 * Cursors are presentation offsets and move when the byte/entry budget evicts
 * the oldest command.  This opaque token follows the state instead, so a
 * cross-model transaction can prove that its exact checkpoint is still
 * retained before moving either side of the transaction.
 */
// 中文：不透明状态令牌，用于定位历史节点。
export interface HistoryStateToken {
  readonly [HISTORY_STATE_TOKEN]: true;
}

function createHistoryStateToken(): HistoryStateToken {
  return Object.freeze({}) as HistoryStateToken;
}

export type HistoryRecordResult = "recorded" | "oversized";

export type HistoryDirection = "before" | "after";

// 中文：时间线中的一条保留命令。
/** One retained command in chronological order, without copying its payload. */
export interface ByteBudgetTimelineEntry<T extends ByteSized> {
  /** The state immediately after this command is applied. */
  readonly cursor: number;
  readonly byteSize: number;
  readonly item: T;
}

// 中文：命令前后的状态令牌与执行情况。
export interface ByteBudgetStateTransition<T extends ByteSized> {
  readonly item: T;
  readonly beforeStateToken: HistoryStateToken;
  readonly afterStateToken: HistoryStateToken;
  readonly applied: boolean;
}

/** Owns the undo/redo stacks and keeps their combined payload under budget. */
// 中文：按总字节数淘汰的撤销/重做双栈。
export class ByteBudgetHistory<T extends ByteSized> {
  private readonly undoItems: T[] = [];
  private readonly redoItems: T[] = [];
  /** State immediately after the correspondingly indexed command. */
  private readonly undoStateTokens: HistoryStateToken[] = [];
  private readonly redoStateTokens: HistoryStateToken[] = [];
  /** State before the first retained command. Advances when the head is evicted. */
  private originStateToken = createHistoryStateToken();
  private undoPayloadBytes = 0;
  private redoPayloadBytes = 0;
  readonly limits: HistoryLimits;

  constructor(limits: Partial<HistoryLimits> = {}) {
    this.limits = {
      totalBytes: validLimit(limits.totalBytes, DEFAULT_HISTORY_LIMITS.totalBytes),
      commandBytes: validLimit(limits.commandBytes, DEFAULT_HISTORY_LIMITS.commandBytes),
      maxEntries: validLimit(limits.maxEntries, DEFAULT_HISTORY_LIMITS.maxEntries),
    };
  }

  get canUndo(): boolean { return this.undoItems.length > 0; }
  get canRedo(): boolean { return this.redoItems.length > 0; }
  get undoCount(): number { return this.undoItems.length; }
  get redoCount(): number { return this.redoItems.length; }
  get undoBytes(): number { return this.undoPayloadBytes; }
  get redoBytes(): number { return this.redoPayloadBytes; }
  get totalBytes(): number { return this.undoPayloadBytes + this.redoPayloadBytes; }
  get undoTop(): T | null { return this.undoItems[this.undoItems.length - 1] ?? null; }
  get redoTop(): T | null { return this.redoItems[this.redoItems.length - 1] ?? null; }
  get stateToken(): HistoryStateToken {
    return this.undoStateTokens[this.undoStateTokens.length - 1] ?? this.originStateToken;
  }
  /** Earliest state that can still be reached on the retained branch. */
  get retainedOriginStateToken(): HistoryStateToken { return this.originStateToken; }
  /** Number of retained commands currently applied. State zero is the retained origin. */
  get cursor(): number { return this.undoItems.length; }
  get length(): number { return this.undoItems.length + this.redoItems.length; }
  /** Presentation cursor for one retained state, or null once that state was evicted. */
  cursorForState(token: HistoryStateToken): number | null {
    return this.cursorOfState(token);
  }
  /** Past and redo future as one chronological, shallow-reference timeline. */
  get timeline(): readonly ByteBudgetTimelineEntry<T>[] {
    return [
      ...this.undoItems,
      ...this.redoItems.slice().reverse(),
    ].map((item, index) => ({ cursor: index + 1, byteSize: item.byteSize, item }));
  }

  /** Chronological commands after one retained state, including redo future. */
  transitionsFrom(token: HistoryStateToken): readonly ByteBudgetStateTransition<T>[] | null {
    const start = this.cursorOfState(token);
    if (start === null) return null;
    const items = [...this.undoItems, ...this.redoItems.slice().reverse()];
    const states = [
      this.originStateToken,
      ...this.undoStateTokens,
      ...this.redoStateTokens.slice().reverse(),
    ];
    return items.slice(start).map((item, offset) => {
      const index = start + offset;
      return {
        item,
        beforeStateToken: states[index],
        afterStateToken: states[index + 1],
        applied: index < this.cursor,
      };
    });
  }

  // 中文：记录一条命令；超出单条预算时清空历史并建立屏障。
  /**
   * Add a branch tip. An oversized edit is a history barrier: retaining older
   * commands would let undo cross an edit for which no inverse exists.
   */
  record(command: T): HistoryRecordResult {
    return this.recordLazy(command.byteSize, () => command);
  }

  // 中文：尺寸已超限时避免构造大体积载荷。
  /** Avoid constructing a large packed payload when its size already rejects it. */
  recordLazy(byteSize: number, create: () => T): HistoryRecordResult {
    this.clearRedo();
    if (byteSize > this.limits.commandBytes) {
      this.clearUndo();
      // The unrecorded command already changed the owner model. Establish a
      // fresh origin so no retained token can be mistaken for that new state.
      this.originStateToken = createHistoryStateToken();
      return "oversized";
    }

    const command = create();
    this.undoItems.push(command);
    this.undoStateTokens.push(createHistoryStateToken());
    this.undoPayloadBytes += command.byteSize;
    while (
      this.undoItems.length > this.limits.maxEntries
      || this.totalBytes > this.limits.totalBytes
    ) {
      const evicted = this.undoItems.shift();
      if (!evicted) break;
      const evictedStateToken = this.undoStateTokens.shift();
      if (!evictedStateToken) throw new Error("History state token is missing for an evicted command.");
      // The state after the evicted command is now the retained origin.
      this.originStateToken = evictedStateToken;
      this.undoPayloadBytes -= evicted.byteSize;
    }
    return "recorded";
  }

  /** Establish an explicit boundary after an edit whose inverse was discarded. */
  barrier(): void {
    this.clear();
    this.originStateToken = createHistoryStateToken();
  }

  /** A successful edit invalidates the alternate future immediately. */
  clearRedo(): void {
    this.redoItems.length = 0;
    this.redoStateTokens.length = 0;
    this.redoPayloadBytes = 0;
  }

  clear(): void {
    this.clearUndo();
    this.clearRedo();
  }

  takeUndo(): T | null {
    const command = this.undoItems.pop();
    if (!command) return null;
    const stateToken = this.undoStateTokens.pop();
    if (!stateToken) throw new Error("History state token is missing for undo.");
    this.undoPayloadBytes -= command.byteSize;
    this.redoItems.push(command);
    this.redoStateTokens.push(stateToken);
    this.redoPayloadBytes += command.byteSize;
    return command;
  }

  takeRedo(): T | null {
    const command = this.redoItems.pop();
    if (!command) return null;
    const stateToken = this.redoStateTokens.pop();
    if (!stateToken) throw new Error("History state token is missing for redo.");
    this.redoPayloadBytes -= command.byteSize;
    this.undoItems.push(command);
    this.undoStateTokens.push(stateToken);
    this.undoPayloadBytes += command.byteSize;
    return command;
  }

  /**
   * Move along the retained branch without recording or clearing either side.
   * The callback replays each command before its stack ownership is changed, so
   * an invalid target and a callback that fails before mutation leave history
   * metadata untouched.
   */
  jumpTo(cursor: number, replay: (item: T, direction: HistoryDirection) => void): boolean {
    if (!Number.isInteger(cursor) || cursor < 0 || cursor > this.length || cursor === this.cursor) return false;
    while (this.cursor > cursor) {
      const command = this.undoTop;
      if (!command) return false;
      replay(command, "before");
      this.takeUndo();
    }
    while (this.cursor < cursor) {
      const command = this.redoTop;
      if (!command) return false;
      replay(command, "after");
      this.takeRedo();
    }
    return true;
  }

  /** Whether an exact state remains on the current retained branch. */
  hasState(token: HistoryStateToken): boolean {
    return this.cursorOfState(token) !== null;
  }

  /**
   * Reach an exact retained state even when head eviction changed its cursor.
   * Returns true when the token was retained, including when already current.
   */
  jumpToState(
    token: HistoryStateToken,
    replay: (item: T, direction: HistoryDirection) => void,
  ): boolean {
    const cursor = this.cursorOfState(token);
    if (cursor === null) return false;
    if (cursor === this.cursor) return this.stateToken === token;
    return this.jumpTo(cursor, replay) && this.stateToken === token;
  }

  private cursorOfState(token: HistoryStateToken): number | null {
    if (token === this.originStateToken) return 0;
    const chronological = [
      ...this.undoStateTokens,
      ...this.redoStateTokens.slice().reverse(),
    ];
    const index = chronological.indexOf(token);
    return index < 0 ? null : index + 1;
  }

  private clearUndo(): void {
    this.undoItems.length = 0;
    this.undoStateTokens.length = 0;
    this.undoPayloadBytes = 0;
  }
}

function validLimit(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

export type HistoryEntry = EditorActor | null | undefined;

export interface HistorySnapshotInput {
  id: number;
  before: HistoryEntry;
  after: HistoryEntry;
}

export interface EditCommandInput {
  label: string;
  changes: readonly HistorySnapshotInput[];
  selectionBefore: readonly number[];
  selectionAfter: readonly number[];
  regionBefore?: RegionSelection | null;
  regionAfter?: RegionSelection | null;
  actorContentBefore: number;
  actorContentAfter: number;
  linksBefore: EditorLink[];
  linksAfter: EditorLink[];
}

const ENTRY_UNDEFINED = 0;
const ENTRY_NULL = 1;
const ENTRY_ACTOR = 2;
const ENTRY_SLOTS = 2;
const ACTOR_META_STRIDE = 4;
const ACTOR_VALUE_STRIDE = 12;
const TRANSFORM_VALUE_COUNT = 9;
const REGION_NULL = 0;
const REGION_SELECTION = 1;
const REGION_SLOTS = 2;
const REGION_VALUE_STRIDE = 8;
const REGION_FACE_NULL = -1;

/** Exact contribution of one before/after actor snapshot to the packed payload. */
// 中文：单个 actor 快照的字节数预算。
export function packedSnapshotByteSize(change: HistorySnapshotInput): number {
  return Int32Array.BYTES_PER_ELEMENT
    + 2 * Uint8Array.BYTES_PER_ELEMENT
    + 2 * Int32Array.BYTES_PER_ELEMENT
    + packedEntryByteSize(change.before)
    + packedEntryByteSize(change.after);
}

/** Command bytes outside its actor snapshots, useful while a group is open. */
// 中文：命令固定部分的字节数。
export function packedCommandFixedByteSize(
  label: string,
  selectionBefore: readonly number[],
  selectionAfter: readonly number[],
  linksBefore: readonly EditorLink[],
  linksAfter: readonly EditorLink[],
  regionBefore: RegionSelection | null = null,
  regionAfter: RegionSelection | null = null,
): number {
  return 7 * Uint32Array.BYTES_PER_ELEMENT
    // The actor param-offset table always has its final zero/terminal entry.
    + Uint32Array.BYTES_PER_ELEMENT
    + Uint32Array.BYTES_PER_ELEMENT + utf8Bytes(label)
    + 2 * Float64Array.BYTES_PER_ELEMENT
    + 2 * Uint32Array.BYTES_PER_ELEMENT
    + (selectionBefore.length + selectionAfter.length) * Int32Array.BYTES_PER_ELEMENT
    + REGION_SLOTS * Uint8Array.BYTES_PER_ELEMENT
    + (Number(regionBefore !== null) + Number(regionAfter !== null))
      * REGION_VALUE_STRIDE * Int32Array.BYTES_PER_ELEMENT
    + linksByteSize(linksBefore)
    + linksByteSize(linksAfter);
}

// 中文：完整命令的字节数预算。
export function packedEditCommandByteSize(input: EditCommandInput): number {
  return packedCommandFixedByteSize(
    input.label,
    input.selectionBefore,
    input.selectionAfter,
    input.linksBefore,
    input.linksAfter,
    input.regionBefore ?? null,
    input.regionAfter ?? null,
  ) + input.changes.reduce((bytes, change) => bytes + packedSnapshotByteSize(change), 0);
}

function packedEntryByteSize(entry: HistoryEntry): number {
  if (entry === null || entry === undefined) return 0;
  return ACTOR_META_STRIDE * Int32Array.BYTES_PER_ELEMENT
    + ACTOR_VALUE_STRIDE * Float64Array.BYTES_PER_ELEMENT
    + Uint32Array.BYTES_PER_ELEMENT
    + entry.params.length * Float64Array.BYTES_PER_ELEMENT;
}

// 中文：紧凑打包的编辑命令，字段按需解码。
/**
 * Compact command payload used by EditorModel history.
 *
 * IDs, state tags, actor metadata, transforms, colours, params, and selection
 * are held in typed arrays. Item-7 free transforms retain a sidecar reference
 * because their exact mirror inverse is associated with object identity in a
 * WeakMap; every other actor is reconstructed from the packed payload.
 */
export class PackedEditCommand implements ByteSized {
  readonly label: string;
  readonly selectionBefore: Int32Array;
  readonly selectionAfter: Int32Array;
  readonly actorContentBefore: number;
  readonly actorContentAfter: number;
  readonly linksBefore: EditorLink[];
  readonly linksAfter: EditorLink[];
  readonly selectionChanged: boolean;
  readonly linksChanged: boolean;
  readonly byteSize: number;

  private readonly ids: Int32Array;
  private readonly entryTags: Uint8Array;
  private readonly actorIndices: Int32Array;
  private readonly actorMeta: Int32Array;
  private readonly actorValues: Float64Array;
  private readonly paramOffsets: Uint32Array;
  private readonly params: Float64Array;
  private readonly identityActors: Map<number, EditorActor> | null;
  private readonly regionTags: Uint8Array;
  private readonly regionValues: Int32Array;

  constructor(input: EditCommandInput) {
    this.label = input.label;
    this.selectionBefore = Int32Array.from(input.selectionBefore);
    this.selectionAfter = Int32Array.from(input.selectionAfter);
    this.actorContentBefore = input.actorContentBefore;
    this.actorContentAfter = input.actorContentAfter;
    this.linksBefore = input.linksBefore;
    this.linksAfter = input.linksAfter;
    const regionBefore = input.regionBefore ?? null;
    const regionAfter = input.regionAfter ?? null;
    this.selectionChanged = !sameIds(input.selectionBefore, input.selectionAfter)
      || !regionSelectionsEqual(regionBefore, regionAfter);
    this.linksChanged = input.linksBefore !== input.linksAfter;

    this.regionTags = new Uint8Array(REGION_SLOTS);
    const regionCount = Number(regionBefore !== null) + Number(regionAfter !== null);
    this.regionValues = new Int32Array(regionCount * REGION_VALUE_STRIDE);
    let regionIndex = 0;
    ([regionBefore, regionAfter] as const).forEach((selection, slot) => {
      if (selection === null) {
        this.regionTags[slot] = REGION_NULL;
        return;
      }
      this.regionTags[slot] = REGION_SELECTION;
      packRegionSelection(selection, regionIndex, this.regionValues);
      regionIndex += 1;
    });

    this.ids = new Int32Array(input.changes.length);
    this.entryTags = new Uint8Array(input.changes.length * ENTRY_SLOTS);
    this.actorIndices = new Int32Array(input.changes.length * ENTRY_SLOTS);
    this.actorIndices.fill(-1);

    let actorCount = 0;
    let paramCount = 0;
    for (const change of input.changes) {
      for (const entry of [change.before, change.after]) {
        if (entry === null || entry === undefined) continue;
        actorCount += 1;
        paramCount += entry.params.length;
      }
    }
    this.actorMeta = new Int32Array(actorCount * ACTOR_META_STRIDE);
    this.actorValues = new Float64Array(actorCount * ACTOR_VALUE_STRIDE);
    this.paramOffsets = new Uint32Array(actorCount + 1);
    this.params = new Float64Array(paramCount);

    let actorIndex = 0;
    let paramOffset = 0;
    let identityActors: Map<number, EditorActor> | null = null;
    input.changes.forEach((change, changeIndex) => {
      this.ids[changeIndex] = change.id;
      ([change.before, change.after] as const).forEach((entry, directionIndex) => {
        const slot = changeIndex * ENTRY_SLOTS + directionIndex;
        if (entry === undefined) {
          this.entryTags[slot] = ENTRY_UNDEFINED;
          return;
        }
        if (entry === null) {
          this.entryTags[slot] = ENTRY_NULL;
          return;
        }

        this.entryTags[slot] = ENTRY_ACTOR;
        this.actorIndices[slot] = actorIndex;
        packActor(entry, actorIndex, this.actorMeta, this.actorValues);
        this.paramOffsets[actorIndex] = paramOffset;
        this.params.set(entry.params, paramOffset);
        paramOffset += entry.params.length;
        if (entry.itemId === HORIZONTALLY_MIRRORABLE_SLOPE_ITEM_ID && entry.transform.mode === 2) {
          identityActors ??= new Map();
          identityActors.set(slot, entry);
        }
        actorIndex += 1;
      });
    });
    this.paramOffsets[actorCount] = paramOffset;
    this.identityActors = identityActors;

    // Exact size of the command's compact binary payload, including the length
    // prefixes needed to walk its variable arrays and UTF-8/link sections.
    this.byteSize = packedEditCommandByteSize(input);
  }

  get changeCount(): number { return this.ids.length; }

  get regionBefore(): RegionSelection | null { return this.regionSelection(0); }
  get regionAfter(): RegionSelection | null { return this.regionSelection(1); }

  changeId(index: number): number {
    return this.ids[index];
  }

  entry(index: number, direction: HistoryDirection): HistoryEntry {
    const slot = index * ENTRY_SLOTS + (direction === "before" ? 0 : 1);
    const tag = this.entryTags[slot];
    if (tag === ENTRY_UNDEFINED) return undefined;
    if (tag === ENTRY_NULL) return null;
    const identity = this.identityActors?.get(slot);
    if (identity) return identity;
    return unpackActor(
      this.ids[index],
      this.actorIndices[slot],
      this.actorMeta,
      this.actorValues,
      this.paramOffsets,
      this.params,
    );
  }

  private regionSelection(slot: 0 | 1): RegionSelection | null {
    if (this.regionTags[slot] === REGION_NULL) return null;
    const valueIndex = slot === 0 || this.regionTags[0] === REGION_NULL ? 0 : 1;
    return unpackRegionSelection(valueIndex, this.regionValues);
  }
}

function packRegionSelection(
  selection: RegionSelection,
  index: number,
  values: Int32Array,
): void {
  const offset = index * REGION_VALUE_STRIDE;
  values.set(selection.box.min, offset);
  values.set(selection.box.max, offset + 3);
  values[offset + 6] = selection.face?.axis ?? REGION_FACE_NULL;
  values[offset + 7] = selection.face?.side ?? REGION_FACE_NULL;
}

function unpackRegionSelection(index: number, values: Int32Array): RegionSelection {
  const offset = index * REGION_VALUE_STRIDE;
  const axis = values[offset + 6];
  return {
    box: {
      min: [values[offset], values[offset + 1], values[offset + 2]],
      max: [values[offset + 3], values[offset + 4], values[offset + 5]],
    },
    face: axis === REGION_FACE_NULL
      ? null
      : { axis: axis as 0 | 1 | 2, side: values[offset + 7] as 0 | 1 },
  };
}

function packActor(
  actor: EditorActor,
  index: number,
  meta: Int32Array,
  values: Float64Array,
): void {
  const metaOffset = index * ACTOR_META_STRIDE;
  const valueOffset = index * ACTOR_VALUE_STRIDE;
  meta[metaOffset] = actor.itemId;
  meta[metaOffset + 1] = actor.actorId;
  meta[metaOffset + 2] = actor.transform.mode;
  meta[metaOffset + 3] = actor.color === null ? 0 : 1;

  const transform = actor.transform;
  if (transform.mode === 1) {
    values.set(transform.cell, valueOffset);
    values[valueOffset + 3] = transform.rotationIndex;
  } else {
    values.set(transform.location, valueOffset);
    values.set(transform.scale, valueOffset + 3);
    if (transform.mode === 2) values.set(transform.rotation, valueOffset + 6);
  }
  if (actor.color) values.set(actor.color, valueOffset + TRANSFORM_VALUE_COUNT);
}

function unpackActor(
  id: number,
  index: number,
  meta: Int32Array,
  values: Float64Array,
  paramOffsets: Uint32Array,
  params: Float64Array,
): EditorActor {
  const metaOffset = index * ACTOR_META_STRIDE;
  const valueOffset = index * ACTOR_VALUE_STRIDE;
  const mode = meta[metaOffset + 2];
  let transform: EditorTransform;
  if (mode === 1) {
    transform = {
      mode: 1,
      cell: [values[valueOffset], values[valueOffset + 1], values[valueOffset + 2]],
      rotationIndex: values[valueOffset + 3],
    };
  } else if (mode === 2) {
    transform = {
      mode: 2,
      location: [values[valueOffset], values[valueOffset + 1], values[valueOffset + 2]],
      scale: [values[valueOffset + 3], values[valueOffset + 4], values[valueOffset + 5]],
      rotation: [values[valueOffset + 6], values[valueOffset + 7], values[valueOffset + 8]],
    };
  } else {
    transform = {
      mode: 3,
      location: [values[valueOffset], values[valueOffset + 1], values[valueOffset + 2]],
      scale: [values[valueOffset + 3], values[valueOffset + 4], values[valueOffset + 5]],
    };
  }
  const color = meta[metaOffset + 3] === 0
    ? null
    : [
      values[valueOffset + TRANSFORM_VALUE_COUNT],
      values[valueOffset + TRANSFORM_VALUE_COUNT + 1],
      values[valueOffset + TRANSFORM_VALUE_COUNT + 2],
    ] as [number, number, number];
  return {
    id,
    itemId: meta[metaOffset],
    actorId: meta[metaOffset + 1],
    transform,
    color,
    params: Array.from(params.subarray(paramOffsets[index], paramOffsets[index + 1])),
  };
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const ids = new Set(a);
  return ids.size === b.length && b.every((id) => ids.has(id));
}

function linksByteSize(links: readonly EditorLink[]): number {
  let bytes = Uint32Array.BYTES_PER_ELEMENT;
  for (const link of links) {
    bytes += Uint8Array.BYTES_PER_ELEMENT
      + Uint32Array.BYTES_PER_ELEMENT
      + (link.kind === "orphan"
        ? link.nodes.length * Int32Array.BYTES_PER_ELEMENT
        : Int32Array.BYTES_PER_ELEMENT + link.children.length * Int32Array.BYTES_PER_ELEMENT);
  }
  return bytes;
}
