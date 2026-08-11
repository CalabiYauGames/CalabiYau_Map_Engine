/**
 * Write a CalabiYau UGC `.data` file entirely in the browser.
 *
 * The inverse of `parseData.ts`.  Two kinds of caller are served, and they want
 * different things from it:
 *
 * - The generators produce large, uniform batches -- one painting is sixteen
 *   thousand identical grid blocks -- so they hand over parallel typed arrays
 *   and get `buildBlankMap` / `appendBlocks`.
 * - The editor produces a handful of arbitrary edits against a file the user
 *   already has, so it hands over an `EditPlan` and gets `applyEdits`.
 *
 * Both share one rule: **anything the plan does not name is copied through as
 * raw bytes rather than re-encoded**.  Outside the actor array that means the
 * map name, the sky/ground indices, the relationship maps and the Detour
 * navigation blob; inside it, every untouched actor record, including fields
 * this parser retains without understanding.  The invariant that pins it, and
 * the one both writer tests assert, is that an empty batch or an empty plan
 * reproduces the source file byte for byte.
 *
 * They also share the other rule, which is about the records this module does
 * write: **an actor's parameter array is three dye floats followed by one float
 * per entry in the item's `CustomProperty` list, always**.  Not "when the item
 * is paintable" -- the game writes `(1, 1, 1)` for the items whose build menu
 * offers no dye picker, and it reads all three back without checking the array
 * length, so a record with none is a null `TArray` dereference at load time.
 * That was a real crash: 打滑块 and 伤害区 are `IfNotColored`, the editor wrote
 * them with an empty array, and the game died opening the map.  `PARAM_COUNT`
 * below is a floor, never a total.
 *
 * The envelope follows `UGC_SaveMapFile`: serialize, zero-pad to the AES block,
 * SHA-1 the padded plaintext, derive the key from that digest, encrypt.
 */

import { aes256EcbEncrypt, expandKey } from "./aesEcb";
import { sha1Bytes } from "./hashes";
import { md5, toHex } from "./md5";
import { decryptUgcFile, parsePayload, DEFAULT_LIMITS, type ParseLimits } from "./parseData";
import { UgcMapError } from "./reader";
import type { MapLinks, UgcMap } from "./types";

const AES_BLOCK_SIZE = 16;
const FILE_VERSION = 7;
/** A mode 1 record with the bare dye: 8 transform + 2 + 4 + 8 + 4 + 12. */
const BLOCK_RECORD_SIZE = 38;
/** A mode 2 record with the bare dye: 1 + 36 transform + 2 + 4 + 8 + 4 + 12. */
const PLATE_RECORD_SIZE = 67;
/** The dye: the leading three parameters every record carries. */
const PARAM_COUNT = 3;
/** What the game stores for an item whose build menu offers no dye picker. */
const UNDYED: readonly [number, number, number] = [255, 255, 255];
/** Bytes each transform mode occupies, mode byte included. */
const TRANSFORM_SIZE: Record<number, number> = { 1: 8, 2: 37, 3: 16 };
/** The first version whose actor record carries a length-prefixed parameter array. */
const MIN_EDITABLE_FILE_VERSION = 6;
/** `int32 actorCount` has to hold the result. */
const MAX_ACTOR_COUNT = 0x7fffffff;

/**
 * Per ItemID, the floats that follow the dye -- the item's `CustomProperty`
 * defaults, as `items-v1.json` publishes them.
 *
 * A batch is a picture or a model, so the tail is the same for every actor of a
 * given item and there is nothing per-actor to carry; the editor, which can
 * place one of anything, passes the same table through `ActorSpec.params`.
 * An item the table does not mention has no custom properties, which is true of
 * 134 of the 150 shipped rows -- so an absent table is a correct fallback for
 * almost every map and, unlike the empty parameter array this replaces, cannot
 * crash the game for any of them.
 */
export type ItemParamTable = Readonly<Record<number, readonly number[]>>;

/** A map with nothing connected to anything, which is most of them. */
export const EMPTY_LINKS: MapLinks = { pairs: [], groups: [] };

const EMPTY_TAIL: readonly number[] = [];

function itemTail(table: ItemParamTable | undefined, itemId: number): readonly number[] {
  const tail = table?.[itemId];
  return tail && tail.length > 0 ? tail : EMPTY_TAIL;
}

/**
 * One painting's worth of grid blocks, in the layout the planner produces.
 *
 * Parallel typed arrays rather than an array of objects: a full-size canvas is
 * sixteen thousand blocks that cross a worker boundary, and these transfer
 * without a structured clone of every field.
 */
export interface BlockBatch {
  kind: "blocks";
  /** Grid indices, three per block: x, y, z. */
  cells: Uint16Array;
  /** Paint colour bytes, three per block, exactly as the colour picker shows. */
  colors: Uint8Array;
  /** ItemID per block. */
  itemIds: Uint16Array;
  /** Shared compact rotation index, 0-3 for yaw 0/90/180/270. */
  rotation: number;
}

/**
 * Freely placed, freely scaled actors -- what a sub-metre picture needs.
 *
 * The compact transform can only say "this cell", so a picture finer than one
 * block per metre has to be written as mode 2 records carrying float position,
 * scale and rotation. Scale and rotation are shared rather than per actor: a
 * picture is a regular grid of identical tiles, so storing them once keeps the
 * transfer to fifteen bytes a tile.
 */
export interface PlateBatch {
  kind: "plates";
  /** UE centimetre positions, three per plate. */
  positions: Float32Array;
  /** Paint colour bytes, three per plate. */
  colors: Uint8Array;
  /** ItemID per plate. */
  itemIds: Uint16Array;
  /** Shared UE scale applied to every plate. */
  scale: [number, number, number];
  /** Shared UE rotation in degrees: pitch, yaw, roll. */
  rotation: [number, number, number];
}

/**
 * Freely placed actors that each carry their own scale -- what a voxel model
 * needs.
 *
 * `PlateBatch` shares one scale because a picture is a grid of identical tiles.
 * A model is not: merging a voxel grid into as few actors as possible produces
 * boxes of every size there is, and a stretched block is the whole point of
 * doing it -- one 1x1x20 actor instead of twenty. Rotation stays shared because
 * a voxel grid is axis aligned by construction.
 */
export interface BoxBatch {
  kind: "boxes";
  /** UE centimetre locations, three per actor. */
  positions: Float32Array;
  /** UE scale, three per actor. */
  scales: Float32Array;
  /** Paint colour bytes, three per actor. */
  colors: Uint8Array;
  /** ItemID per actor. */
  itemIds: Uint16Array;
  /** Shared UE rotation in degrees: pitch, yaw, roll. */
  rotation: [number, number, number];
}

export type ActorBatch = BlockBatch | PlateBatch | BoxBatch;

/**
 * One batch or several, written back to back.
 *
 * A generator that mixes record modes -- grid-aligned cubes as compact mode 1,
 * everything else as mode 2 -- has two batches to write and no reason to care
 * which order the writer puts them in. Every entry point takes either form so a
 * single-batch caller is unaffected.
 */
export type ActorBatches = ActorBatch | readonly ActorBatch[];

function batchList(batches: ActorBatches): readonly ActorBatch[] {
  return Array.isArray(batches) ? (batches as readonly ActorBatch[]) : [batches as ActorBatch];
}

export interface BlankMapOptions {
  /** The mode byte the game prefixes to the file name; 13 in observed maps. */
  gameMode: number;
  /** `EUGCMapSizeByTile`: 0 small, 1 middle, 2 large. */
  mapSize: number;
  /** Payload map name. Real files store the constant "UGCMap". */
  mapName: string;
  skyLevelNameIndex: number;
  groundNameIndex: number;
  /** Custom-property defaults per ItemID; see `ItemParamTable`. */
  itemParams?: ItemParamTable;
}

export const DEFAULT_BLANK_MAP: BlankMapOptions = {
  gameMode: 13,
  mapSize: 2,
  mapName: "UGCMap",
  skyLevelNameIndex: 1,
  groundNameIndex: 0,
};

export interface WrittenMap {
  bytes: Uint8Array;
  /** Total actors in the written file, including any the source already had. */
  actorCount: number;
  mapSize: number;
  gameMode: number;
  fileVersion: number;
}

function blockCount(batch: ActorBatch): number {
  const count = batch.itemIds.length;
  const positions = batch.kind === "blocks" ? batch.cells.length : batch.positions.length;
  if (positions !== count * 3) throw new UgcMapError("actor batch position array does not match its item count");
  if (batch.colors.length !== count * 3) throw new UgcMapError("actor batch colour array does not match its item count");
  if (batch.kind === "blocks") {
    if (!Number.isInteger(batch.rotation) || batch.rotation < 0 || batch.rotation > 3) {
      throw new UgcMapError(`invalid compact rotation index ${batch.rotation}`);
    }
    return count;
  }
  for (const value of batch.rotation) {
    if (!Number.isFinite(value)) throw new UgcMapError("batch rotation must be finite");
  }
  if (batch.kind === "plates") {
    for (const axis of batch.scale) {
      if (!Number.isFinite(axis)) throw new UgcMapError("plate batch scale must be finite");
    }
    if (batch.scale.some((axis) => axis === 0)) throw new UgcMapError("plate batch scale cannot be zero on any axis");
    return count;
  }
  if (batch.scales.length !== count * 3) throw new UgcMapError("actor batch scale array does not match its item count");
  // Per actor rather than once: one zero-scaled box in a hundred thousand is a
  // block the game draws as nothing, and finding that by eye is hopeless.
  for (let index = 0; index < batch.scales.length; index += 1) {
    const axis = batch.scales[index];
    if (!Number.isFinite(axis)) throw new UgcMapError(`box[${Math.floor(index / 3)}] has a non-finite scale`);
    if (axis === 0) throw new UgcMapError(`box[${Math.floor(index / 3)}] scale cannot be zero on any axis`);
  }
  return count;
}

/**
 * Write the fields every actor record shares, after its transform.
 *
 * `actorId` 0 and a zero unknown value are what the game itself writes for a
 * plain unconnected block. The parameters are the paint colour the renderer
 * reads back in `encode.paintColor`, followed by whatever the item's custom
 * properties add -- see the module comment for why the dye is unconditional.
 * Returns the byte length written, since the tail makes the record variable.
 */
function writeActorTail(
  view: DataView,
  offset: number,
  itemId: number,
  colors: Uint8Array,
  index: number,
  tail: readonly number[],
): number {
  view.setUint16(offset, itemId, true);
  view.setInt32(offset + 2, 0, true); // actorId
  view.setUint32(offset + 6, 0, true); // unknownValue, low half
  view.setUint32(offset + 10, 0, true); // unknownValue, high half
  view.setInt32(offset + 14, PARAM_COUNT + tail.length, true);
  view.setFloat32(offset + 18, colors[index * 3] / 255, true);
  view.setFloat32(offset + 22, colors[index * 3 + 1] / 255, true);
  view.setFloat32(offset + 26, colors[index * 3 + 2] / 255, true);
  tail.forEach((value, slot) => view.setFloat32(offset + 30 + slot * 4, value, true));
  return 30 + tail.length * 4;
}

/** How many bytes `count` records take once each item's tail is counted. */
function batchByteLength(base: number, itemIds: Uint16Array, count: number, table: ItemParamTable | undefined): number {
  let total = count * base;
  if (table) for (let index = 0; index < count; index += 1) total += itemTail(table, itemIds[index]).length * 4;
  return total;
}

/**
 * Encode grid blocks as mode 1 records.
 *
 * The compact transform is what the game writes for a plain placed block: the
 * six location bytes are the grid index split low/high, which is why the
 * planner works in cells rather than centimetres.
 */
function encodeBlocks(batch: BlockBatch, count: number, table: ItemParamTable | undefined): Uint8Array {
  const out = new Uint8Array(batchByteLength(BLOCK_RECORD_SIZE, batch.itemIds, count, table));
  const view = new DataView(out.buffer);
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    const x = batch.cells[index * 3];
    const y = batch.cells[index * 3 + 1];
    const z = batch.cells[index * 3 + 2];
    view.setUint8(offset, 1);
    // Location bytes are stored high-triple first: X = b3*100 + b0*25600 + 50.
    view.setUint8(offset + 1, (x >>> 8) & 0xff);
    view.setUint8(offset + 2, (y >>> 8) & 0xff);
    view.setUint8(offset + 3, (z >>> 8) & 0xff);
    view.setUint8(offset + 4, x & 0xff);
    view.setUint8(offset + 5, y & 0xff);
    view.setUint8(offset + 6, z & 0xff);
    view.setUint8(offset + 7, batch.rotation);
    offset += 8 + writeActorTail(view, offset + 8, batch.itemIds[index], batch.colors, index, itemTail(table, batch.itemIds[index]));
  }
  return out;
}

/** Encode freely placed, scaled actors as mode 2 records. */
function encodePlates(batch: PlateBatch, count: number, table: ItemParamTable | undefined): Uint8Array {
  const out = new Uint8Array(batchByteLength(PLATE_RECORD_SIZE, batch.itemIds, count, table));
  const view = new DataView(out.buffer);
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    view.setUint8(offset, 2);
    for (let axis = 0; axis < 3; axis += 1) {
      const position = batch.positions[index * 3 + axis];
      if (!Number.isFinite(position)) throw new UgcMapError(`plate[${index}] has a non-finite position`);
      view.setFloat32(offset + 1 + axis * 4, position, true);
      view.setFloat32(offset + 13 + axis * 4, batch.scale[axis], true);
      view.setFloat32(offset + 25 + axis * 4, batch.rotation[axis], true);
    }
    offset += 37 + writeActorTail(view, offset + 37, batch.itemIds[index], batch.colors, index, itemTail(table, batch.itemIds[index]));
  }
  return out;
}

/** Encode freely placed actors that each carry their own scale, as mode 2. */
function encodeBoxes(batch: BoxBatch, count: number, table: ItemParamTable | undefined): Uint8Array {
  const out = new Uint8Array(batchByteLength(PLATE_RECORD_SIZE, batch.itemIds, count, table));
  const view = new DataView(out.buffer);
  let offset = 0;
  for (let index = 0; index < count; index += 1) {
    view.setUint8(offset, 2);
    for (let axis = 0; axis < 3; axis += 1) {
      const position = batch.positions[index * 3 + axis];
      if (!Number.isFinite(position)) throw new UgcMapError(`box[${index}] has a non-finite position`);
      view.setFloat32(offset + 1 + axis * 4, position, true);
      view.setFloat32(offset + 13 + axis * 4, batch.scales[index * 3 + axis], true);
      view.setFloat32(offset + 25 + axis * 4, batch.rotation[axis], true);
    }
    offset += 37 + writeActorTail(view, offset + 37, batch.itemIds[index], batch.colors, index, itemTail(table, batch.itemIds[index]));
  }
  return out;
}

function encodeOne(batch: ActorBatch, table: ItemParamTable | undefined): { bytes: Uint8Array; count: number } {
  const count = blockCount(batch);
  if (batch.kind === "blocks") return { bytes: encodeBlocks(batch, count, table), count };
  if (batch.kind === "plates") return { bytes: encodePlates(batch, count, table), count };
  return { bytes: encodeBoxes(batch, count, table), count };
}

function encodeBatch(batches: ActorBatches, table: ItemParamTable | undefined): { bytes: Uint8Array; count: number } {
  const parts: Uint8Array[] = [];
  let count = 0;
  for (const batch of batchList(batches)) {
    const encoded = encodeOne(batch, table);
    parts.push(encoded.bytes);
    count += encoded.count;
  }
  return { bytes: parts.length === 1 ? parts[0] : concat(parts), count };
}

/** An Unreal `FString`: length in units including the NUL, then the units. */
function serializeFString(value: string): Uint8Array {
  const ascii = /^[\x20-\x7e]*$/.test(value);
  if (ascii) {
    const raw = new TextEncoder().encode(value);
    const out = new Uint8Array(4 + raw.length + 1);
    new DataView(out.buffer).setInt32(0, raw.length + 1, true);
    out.set(raw, 4);
    return out;
  }
  const units = [...value].flatMap((char) => {
    const code = char.codePointAt(0) as number;
    if (code <= 0xffff) return [code];
    const rest = code - 0x10000;
    return [0xd800 + (rest >> 10), 0xdc00 + (rest & 0x3ff)];
  });
  const out = new Uint8Array(4 + units.length * 2 + 2);
  const view = new DataView(out.buffer);
  view.setInt32(0, -(units.length + 1), true);
  units.forEach((unit, index) => view.setUint16(4 + index * 2, unit, true));
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function int32(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setInt32(0, value, true);
  return out;
}

/**
 * Pad, hash, encrypt and prefix a logical payload.
 *
 * The SHA-1 covers the padding, and the AES key is the 32 ASCII characters of
 * that digest's MD5 -- so the digest in the header both authenticates the
 * plaintext and derives the key that hides it.
 */
async function seal(gameMode: number, fileVersion: number, payload: Uint8Array): Promise<Uint8Array> {
  if (!Number.isInteger(gameMode) || gameMode < 0 || gameMode > 0xff) throw new UgcMapError(`game mode ${gameMode} does not fit in a byte`);
  const padded = new Uint8Array(payload.length + (AES_BLOCK_SIZE - (payload.length % AES_BLOCK_SIZE)) % AES_BLOCK_SIZE);
  padded.set(payload);
  const digest = await sha1Bytes(padded);
  const key = new TextEncoder().encode(toHex(md5(digest)));
  const ciphertext = aes256EcbEncrypt(expandKey(key), padded);
  const out = new Uint8Array(1 + 4 + digest.length + ciphertext.length);
  const view = new DataView(out.buffer);
  view.setUint8(0, gameMode);
  view.setInt32(1, fileVersion, true);
  out.set(digest, 5);
  out.set(ciphertext, 5 + digest.length);
  return out;
}

/** Write a map whose only contents are `batch`. */
export async function buildBlankMap(batch: ActorBatches, options: BlankMapOptions = DEFAULT_BLANK_MAP): Promise<WrittenMap> {
  const { bytes: actors, count } = encodeBatch(batch, options.itemParams);
  const payload = concat([
    serializeFString(options.mapName),
    Uint8Array.of(options.mapSize & 0xff),
    int32(count),
    actors,
    int32(options.skyLevelNameIndex),
    int32(options.groundNameIndex),
    int32(0), // connect actor ID map
    int32(0), // main-child actor ID map
    int32(0), // version 7 navigation blob
  ]);
  return {
    bytes: await seal(options.gameMode, FILE_VERSION, payload),
    actorCount: count,
    mapSize: options.mapSize,
    gameMode: options.gameMode,
    fileVersion: FILE_VERSION,
  };
}

export interface AppendResult extends WrittenMap {
  /** Actors the source file already held, before the batch was added. */
  sourceActorCount: number;
}

/**
 * Splice `batch` into an existing file and re-seal it.
 *
 * The source is fully parsed first rather than trusted: a file whose actor
 * array does not end where the writer thinks it does would produce a map that
 * decrypts and then deserializes into garbage, which is far harder to diagnose
 * than a refusal here.
 */
export async function appendBlocks(
  sourceBytes: Uint8Array,
  batch: ActorBatches,
  itemParams?: ItemParamTable,
  limits: ParseLimits = DEFAULT_LIMITS,
): Promise<AppendResult> {
  const { bytes: actors, count } = encodeBatch(batch, itemParams);
  const map = parsePayload(await decryptUgcFile(sourceBytes), limits);
  if (map.header.fileVersion < 6) {
    throw new UgcMapError(`file version ${map.header.fileVersion} stores no per-actor parameters, so it cannot carry painted blocks`);
  }
  const { prefixEnd, actorsStart, actorsEnd, logicalEnd } = map.sections;
  const total = map.actors.length + count;
  const payload = concat([
    map.plaintext.subarray(0, prefixEnd),
    int32(total),
    map.plaintext.subarray(actorsStart, actorsEnd),
    actors,
    map.plaintext.subarray(actorsEnd, logicalEnd),
  ]);
  return {
    bytes: await seal(map.header.gameMode, map.header.fileVersion, payload),
    actorCount: total,
    sourceActorCount: map.actors.length,
    mapSize: map.mapSize,
    gameMode: map.header.gameMode,
    fileVersion: map.header.fileVersion,
  };
}

/* -------------------------------------------------------------------------- *
 * Arbitrary actors: what the editor writes.
 * -------------------------------------------------------------------------- */

/**
 * One actor's placement, in the two forms worth authoring.
 *
 * Mode 1 is the compact grid record the game writes for a plain placed block:
 * six location bytes and a quarter turn, 38 bytes all in. Mode 2 is the free
 * one -- float location, scale and rotation -- and is what anything off the
 * grid, rotated off a quarter turn or scaled has to become.
 *
 * Mode 3 is deliberately not writable. Its scale is one byte per axis, so it
 * can express nothing mode 2 cannot, and promoting an edited mode 3 actor to
 * mode 2 costs 51 bytes and removes a case from every caller. Mode 3 records
 * the editor never touches are still copied through untouched.
 */
export type TransformSpec =
  | { mode: 1; cell: readonly [number, number, number]; rotationIndex: number }
  | {
    mode: 2;
    /** Unreal centimetres. */
    location: readonly [number, number, number];
    scale: readonly [number, number, number];
    /** Unreal degrees: pitch, yaw, roll. */
    rotation: readonly [number, number, number];
  };

/** A whole actor, as something that did not come from the source file. */
export interface ActorSpec {
  transform: TransformSpec;
  itemId: number;
  /** 0 for a plain unconnected actor, which is what the game writes. */
  actorId?: number;
  /**
   * Paint colour bytes, or null for an actor nobody has dyed.
   *
   * Null is white, not "no parameters": the game stores `(1, 1, 1)` for every
   * item whose build menu offers no dye picker, and reads the three floats back
   * unconditionally. See the module comment.
   */
  color: readonly [number, number, number] | null;
  /**
   * The floats that follow the dye -- this item's `CustomProperty` values.
   *
   * Omitted means the item has none. Getting the *length* wrong is what matters:
   * the game indexes this array by the item's property order without a bounds
   * check, so a 伤害区 written with no `ValueFactor` reads whatever is past the
   * array as its damage multiplier.
   */
  params?: readonly number[];
}

/**
 * A change to an actor the source file already has.
 *
 * Every field is optional on purpose: an omitted one is not "unchanged by
 * coincidence" but "do not touch these bytes". That is what lets a colour-only
 * edit leave a mode 3 transform, an undecoded `unknownValue` and a fourth
 * parameter exactly as the game wrote them.
 */
export interface ActorEditSpec {
  /** Index into the source file's actor array. */
  index: number;
  transform?: TransformSpec;
  itemId?: number;
  /**
   * A new `Ord` for a record that had none.
   *
   * The relationship maps address actors by this number, so an actor the user
   * has just connected needs one even though nothing about it moved. Changing
   * one an actor already had would re-point every link naming it, so callers
   * only ever hand out fresh IDs.
   */
  actorId?: number;
  /** Rewrites the leading three parameters; any beyond them survive. */
  color?: readonly [number, number, number];
  /**
   * Rewrites everything *after* the dye: the item's custom properties.
   *
   * The two halves are separate because they are edited separately -- a repaint
   * must not disturb a 血量 the editor never showed, and setting a 血量 must not
   * round-trip a dye through bytes. Omitted keeps whatever the source stored.
   */
  params?: readonly number[];
}

/** Map-wide fields an editor can change without touching a single actor. */
export interface MapHeaderPatch {
  gameMode?: number;
  mapName?: string;
  mapSize?: number;
  skyLevelNameIndex?: number;
  groundNameIndex?: number;
}

export interface EditPlan {
  /** Source indices to drop. */
  deleted?: readonly number[];
  edited?: readonly ActorEditSpec[];
  added?: readonly ActorSpec[];
  header?: MapHeaderPatch;
  /**
   * The relationship maps the written file should have, replacing the source's.
   *
   * Omitted means "keep the source's bytes", which is right for a plan that
   * touches no linked actor and is what preserves the byte-for-byte invariant.
   * Supplied, it is the *complete* set rather than a delta: a link is a fact
   * about two actors, and expressing "the ones that survive" as a delta means
   * every caller re-deriving which endpoints a deletion took with it.
   */
  links?: MapLinks;
}

export interface EditResult extends WrittenMap {
  sourceActorCount: number;
  deletedCount: number;
  editedCount: number;
  addedCount: number;
  /** Untouched records whose parameter array was too short to be loadable. */
  repairedCount: number;
  /** Connected pairs the written file carries: 传送门 and 机关门套件. */
  pairCount: number;
  /** Main-child groups the written file carries. */
  groupCount: number;
}

function requireInteger(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new UgcMapError(`${label} must be an integer in [${min}, ${max}], got ${value}`);
  }
  return value;
}

function requireFinite3(values: readonly [number, number, number], label: string): void {
  for (const value of values) if (!Number.isFinite(value)) throw new UgcMapError(`${label} must be finite`);
}

function encodeTransformSpec(spec: TransformSpec, label: string): Uint8Array {
  if (spec.mode === 1) {
    const out = new Uint8Array(TRANSFORM_SIZE[1]);
    const cell = spec.cell.map((value, axis) => requireInteger(value, 0, 0xffff, `${label} cell axis ${axis}`));
    out[0] = 1;
    // Location bytes are stored high-triple first: X = b3*100 + b0*25600 + 50.
    out[1] = (cell[0] >>> 8) & 0xff;
    out[2] = (cell[1] >>> 8) & 0xff;
    out[3] = (cell[2] >>> 8) & 0xff;
    out[4] = cell[0] & 0xff;
    out[5] = cell[1] & 0xff;
    out[6] = cell[2] & 0xff;
    out[7] = requireInteger(spec.rotationIndex, 0, 3, `${label} rotation index`);
    return out;
  }
  requireFinite3(spec.location, `${label} location`);
  requireFinite3(spec.scale, `${label} scale`);
  requireFinite3(spec.rotation, `${label} rotation`);
  // A zero scale is allowed here, unlike in the batch encoders above, and the
  // difference is who is asking. A batch is generated -- a picture cut into
  // tiles, a model cut into boxes -- and one zero-scaled tile among a hundred
  // thousand is a bug in the generator that nobody would ever find by eye. A
  // record from the editor was typed or dragged by a person, one at a time, who
  // can see the result; flattening a block so the game draws nothing is a thing
  // they may legitimately want, and the float has somewhere to put it.
  const out = new Uint8Array(TRANSFORM_SIZE[2]);
  const view = new DataView(out.buffer);
  view.setUint8(0, 2);
  for (let axis = 0; axis < 3; axis += 1) {
    view.setFloat32(1 + axis * 4, spec.location[axis], true);
    view.setFloat32(13 + axis * 4, spec.scale[axis], true);
    view.setFloat32(25 + axis * 4, spec.rotation[axis], true);
  }
  return out;
}

/** Everything after the transform, at whatever length the parameters need. */
function encodeActorTail(itemId: number, actorId: number, unknownValue: bigint, params: readonly number[], label: string): Uint8Array {
  requireInteger(itemId, 0, 0xffff, `${label} item ID`);
  requireInteger(actorId, -0x80000000, 0x7fffffff, `${label} actor ID`);
  const out = new Uint8Array(2 + 4 + 8 + 4 + params.length * 4);
  const view = new DataView(out.buffer);
  view.setUint16(0, itemId, true);
  view.setInt32(2, actorId, true);
  view.setBigUint64(6, unknownValue, true);
  view.setInt32(14, params.length, true);
  params.forEach((value, index) => view.setFloat32(18 + index * 4, value, true));
  return out;
}

/**
 * The parameter array a paint colour produces.
 *
 * The dye is always written -- an undyed actor is white, not parameterless --
 * and `tail` is whatever belongs after it: the item's custom properties for a
 * new actor, or the source record's own parameters past the dye for an edited
 * one, which is how a value this editor cannot show survives being repainted.
 */
function dyeParams(color: readonly [number, number, number] | null, tail: readonly number[], label: string): number[] {
  const dye = (color ?? UNDYED).map((channel, axis) => requireInteger(channel, 0, 255, `${label} colour channel ${axis}`) / 255);
  for (const value of tail) {
    if (!Number.isFinite(value)) throw new UgcMapError(`${label} custom parameter must be finite`);
  }
  return [...dye, ...tail];
}

function encodeActorSpec(spec: ActorSpec, label: string): Uint8Array {
  return concat([
    encodeTransformSpec(spec.transform, label),
    encodeActorTail(spec.itemId, spec.actorId ?? 0, 0n, dyeParams(spec.color, spec.params ?? EMPTY_TAIL, label), label),
  ]);
}

/** The bytes of a source record's transform, whichever mode it uses. */
function sourceTransform(map: UgcMap, index: number): Uint8Array {
  const start = map.actorOffsets[index];
  return map.plaintext.subarray(start, start + TRANSFORM_SIZE[map.actors[index].transform.mode]);
}

/** Re-encode one source record with an edit applied, copying what it can. */
function editedRecord(map: UgcMap, edit: ActorEditSpec): Uint8Array {
  const source = map.actors[edit.index];
  const label = `edited actor[${edit.index}]`;
  const tail = encodeActorTail(
    edit.itemId ?? source.itemId,
    edit.actorId ?? source.actorId,
    source.unknownValue,
    editedParams(source.params, edit, label),
    label,
  );
  // No transform in the edit means "keep these bytes". Re-deriving one from the
  // parsed values would be exact for modes 1 and 2, but mode 3's byte scale has
  // no home in `TransformSpec` at all, and copying is shorter than special-casing.
  const transform = edit.transform ? encodeTransformSpec(edit.transform, label) : sourceTransform(map, edit.index);
  return concat([transform, tail]);
}

/**
 * A parameter array with the dye the game always writes put back.
 *
 * The game cannot produce a record with fewer than three parameters, so one is
 * damage -- and the only known source of it is an earlier build of this editor,
 * which wrote an empty array for every item the build menu will not dye. Such a
 * map crashes the game on load, so it is repaired rather than copied forward.
 * Anything shorter than the dye is dropped rather than shifted: a partial dye
 * has no meaning to move up.
 */
function repairedParams(params: readonly number[]): readonly number[] {
  return params.length >= PARAM_COUNT ? params : [...UNDYED.map((channel) => channel / 255)];
}

/**
 * One record's parameter array with whichever halves the edit replaced.
 *
 * The dye and the custom tail are independent: an edit that names neither gets
 * the source's array back untouched (so a mode 3 record's floats are not even
 * re-rounded), one that names the colour keeps the tail, and one that names the
 * parameters keeps the dye exactly as the file stored it rather than putting it
 * through a byte.
 */
function editedParams(source: readonly number[], edit: ActorEditSpec, label: string): readonly number[] {
  if (!edit.color && !edit.params) return repairedParams(source);
  const repaired = repairedParams(source);
  const tail = edit.params ?? repaired.slice(PARAM_COUNT);
  for (const value of tail) {
    if (!Number.isFinite(value)) throw new UgcMapError(`${label} custom parameter must be finite`);
  }
  if (!edit.color) return [...repaired.slice(0, PARAM_COUNT), ...tail];
  return dyeParams(edit.color, tail, label);
}

/** Re-encode an untouched record whose parameter array the game would reject. */
function repairedRecord(map: UgcMap, index: number): Uint8Array {
  const source = map.actors[index];
  return concat([
    sourceTransform(map, index),
    encodeActorTail(source.itemId, source.actorId, source.unknownValue, repairedParams(source.params), `actor[${index}]`),
  ]);
}

function patchLevelIndices(suffix: Uint8Array, header: MapHeaderPatch): Uint8Array {
  if (header.skyLevelNameIndex === undefined && header.groundNameIndex === undefined) return suffix;
  if (suffix.length < 8) throw new UgcMapError("payload has no room for the sky and ground indices");
  const patched = suffix.slice();
  const view = new DataView(patched.buffer);
  if (header.skyLevelNameIndex !== undefined) view.setInt32(0, header.skyLevelNameIndex, true);
  if (header.groundNameIndex !== undefined) view.setInt32(4, header.groundNameIndex, true);
  return patched;
}

/**
 * Serialize the two relationship maps.
 *
 * `TMap<int32, int32>` then `TMap<int32, TArray<int32>>`, both as a count
 * followed by their entries -- and both in the order given, because the child
 * list of a 小兵出生点 *is* the patrol route. Neither map exists in a file old
 * enough not to have it, hence the version gates rather than "write an empty
 * one and let the reader shrug".
 */
function encodeLinks(links: MapLinks, fileVersion: number): Uint8Array {
  const parts: Uint8Array[] = [];
  if (fileVersion >= 5) {
    parts.push(int32(links.pairs.length));
    for (const [main, partner] of links.pairs) parts.push(int32(main), int32(partner));
  }
  if (fileVersion >= 6) {
    parts.push(int32(links.groups.length));
    for (const group of links.groups) {
      parts.push(int32(group.main), int32(group.children.length));
      for (const child of group.children) parts.push(int32(child));
    }
  }
  return concat(parts);
}

/**
 * Refuse a link that points at an actor the file will not contain.
 *
 * A dangling `Ord` is the failure this whole path exists to prevent: the game
 * resolves a pair by looking its partner up among the actors it spawned, and an
 * ID nobody claims is a lookup that returns nothing at exactly the moment the
 * map is being built. The caller computing which links survive a deletion is
 * doing real work with real bugs in it, so the writer checks rather than trusts.
 *
 * Zero is rejected for the same reason it is the default: it is what every
 * unconnected block carries, so a link to it names thousands of actors at once.
 */
function validateLinks(links: MapLinks, liveIds: Set<number>): void {
  const require = (id: number, what: string): void => {
    if (id === 0) throw new UgcMapError(`${what} names actor ID 0, which is what an unconnected actor carries`);
    if (!liveIds.has(id)) throw new UgcMapError(`${what} names actor ID ${id}, which no actor in the written file has`);
  };
  const claimed = new Set<number>();
  for (const [main, partner] of links.pairs) {
    require(main, "connected pair");
    require(partner, "connected pair");
    if (main === partner) throw new UgcMapError(`actor ID ${main} is paired with itself`);
    // One partner, one owner: the game reads the map as `TMap<int32, int32>`,
    // so a repeated key silently loses every entry but the last.
    if (claimed.has(main)) throw new UgcMapError(`actor ID ${main} appears as the key of two connected pairs`);
    claimed.add(main);
  }
  const mains = new Set<number>();
  for (const group of links.groups) {
    require(group.main, "actor group");
    if (mains.has(group.main)) throw new UgcMapError(`actor ID ${group.main} is the main of two groups`);
    mains.add(group.main);
    const seen = new Set<number>();
    for (const child of group.children) {
      require(child, `group of actor ${group.main}`);
      if (child === group.main) throw new UgcMapError(`actor ID ${child} is its own group's child`);
      if (seen.has(child)) throw new UgcMapError(`actor ID ${child} appears twice in the group of ${group.main}`);
      seen.add(child);
    }
  }
}

/** Where the actor array's own bytes come from, per source index. */
function planIndex(plan: EditPlan, actorCount: number): { deleted: Set<number>; edits: Map<number, ActorEditSpec> } {
  const deleted = new Set<number>();
  for (const index of plan.deleted ?? []) {
    requireInteger(index, 0, Math.max(actorCount - 1, 0), "deleted actor index");
    deleted.add(index);
  }
  const edits = new Map<number, ActorEditSpec>();
  for (const edit of plan.edited ?? []) {
    requireInteger(edit.index, 0, Math.max(actorCount - 1, 0), "edited actor index");
    // Both would be a caller whose own model disagrees with itself, and quietly
    // picking one hides that far longer than refusing does.
    if (deleted.has(edit.index)) throw new UgcMapError(`actor ${edit.index} is both deleted and edited`);
    if (edits.has(edit.index)) throw new UgcMapError(`actor ${edit.index} is edited twice in one plan`);
    edits.set(edit.index, edit);
  }
  return { deleted, edits };
}

/**
 * Apply an edit plan to an existing file and re-seal it.
 *
 * Untouched actors are spliced as raw bytes and everything outside the actor
 * array is spliced too, so an empty plan reproduces the source byte for byte --
 * which is the check that the offsets are right, exactly as it is for
 * `appendBlocks`.
 *
 * The one exception is a record whose parameter array is shorter than the dye.
 * No build of the game writes one, so it can only have come from an earlier
 * build of this editor, and leaving it alone means the map goes on crashing the
 * game however many times it is re-saved. Those are re-encoded and counted in
 * `repairedCount` so the caller can say so; a file the game wrote has none, and
 * the byte-for-byte invariant is untouched for every such file.
 */
export async function applyEdits(
  sourceBytes: Uint8Array,
  plan: EditPlan,
  limits: ParseLimits = DEFAULT_LIMITS,
): Promise<EditResult> {
  const map = parsePayload(await decryptUgcFile(sourceBytes), limits);
  if (map.header.fileVersion < MIN_EDITABLE_FILE_VERSION) {
    throw new UgcMapError(
      `file version ${map.header.fileVersion} stores actor parameters in a fixed layout this editor cannot rewrite; ` +
        `version ${MIN_EDITABLE_FILE_VERSION} or later is required`,
    );
  }
  const { deleted, edits } = planIndex(plan, map.actors.length);
  const added = plan.added ?? [];

  const parts: Uint8Array[] = [];
  // Every actor ID the written file will contain, for `validateLinks`. Built
  // here rather than after the fact because it is exactly the set of records
  // this loop decides to keep.
  const liveIds = new Set<number>();
  let count = 0;
  let repairedCount = 0;
  for (let index = 0; index < map.actors.length; index += 1) {
    if (deleted.has(index)) continue;
    const edit = edits.get(index);
    if (edit) parts.push(editedRecord(map, edit));
    else if (map.actors[index].params.length < PARAM_COUNT) {
      parts.push(repairedRecord(map, index));
      repairedCount += 1;
    } else parts.push(map.plaintext.subarray(map.actorOffsets[index], map.actorOffsets[index + 1]));
    // The `Ord` the written record will carry, which an edit may have supplied
    // for a source actor that had none.
    const actorId = edit?.actorId ?? map.actors[index].actorId;
    if (actorId !== 0) liveIds.add(actorId);
    count += 1;
  }
  added.forEach((spec, ordinal) => {
    parts.push(encodeActorSpec(spec, `added actor[${ordinal}]`));
    if (spec.actorId) liveIds.add(spec.actorId);
    count += 1;
  });
  if (count > MAX_ACTOR_COUNT) throw new UgcMapError(`${count} actors overflow the int32 actor count`);

  const header = plan.header ?? {};
  const gameMode = header.gameMode ?? map.header.gameMode;
  const mapSize = header.mapSize === undefined ? map.mapSize : requireInteger(header.mapSize, 0, 0xff, "map size");
  const prefix = header.mapName === undefined && header.mapSize === undefined
    ? map.plaintext.subarray(0, map.sections.prefixEnd)
    : concat([serializeFString(header.mapName ?? map.mapName), Uint8Array.of(mapSize)]);

  // Assembled by hand rather than with a spread: a plan may carry a hundred
  // thousand records, and spreading that many arguments overflows the stack.
  const sections: Uint8Array[] = [prefix, int32(count)];
  for (const part of parts) sections.push(part);
  sections.push(suffixBytes(map, plan, header));

  const links = plan.links ?? map.links;
  return {
    bytes: await seal(gameMode, map.header.fileVersion, concat(sections)),
    actorCount: count,
    sourceActorCount: map.actors.length,
    deletedCount: deleted.size,
    editedCount: edits.size,
    addedCount: added.length,
    repairedCount,
    pairCount: links.pairs.length,
    groupCount: links.groups.length,
    mapSize,
    gameMode,
    fileVersion: map.header.fileVersion,
  };

  /**
   * Everything after the actor array: the two level presets, the relationship
   * maps, and the navigation blob.
   *
   * The whole run is copied verbatim unless the plan replaces the links, so a
   * plan that touches no relationship cannot perturb a single byte of the half
   * megabyte of Detour data sitting behind them.
   */
  function suffixBytes(source: UgcMap, editPlan: EditPlan, patch: MapHeaderPatch): Uint8Array {
    const { actorsEnd, linksStart, linksEnd, logicalEnd } = source.sections;
    if (!editPlan.links) return patchLevelIndices(source.plaintext.subarray(actorsEnd, logicalEnd), patch);
    validateLinks(editPlan.links, liveIds);
    return concat([
      patchLevelIndices(source.plaintext.subarray(actorsEnd, linksStart), patch),
      encodeLinks(editPlan.links, source.header.fileVersion),
      source.plaintext.subarray(linksEnd, logicalEnd),
    ]);
  }
}

/** Write a fresh map whose contents are exactly `actors`, and their links. */
export async function writeMapFromSpecs(
  actors: readonly ActorSpec[],
  options: BlankMapOptions = DEFAULT_BLANK_MAP,
  links: MapLinks = EMPTY_LINKS,
): Promise<WrittenMap> {
  const mapSize = requireInteger(options.mapSize, 0, 0xff, "map size");
  const sections: Uint8Array[] = [serializeFString(options.mapName), Uint8Array.of(mapSize), int32(actors.length)];
  // A spec that names no custom parameters falls back to the item table, so a
  // caller assembling actors by hand cannot forget the tail an item needs.
  actors.forEach((spec, index) => sections.push(encodeActorSpec(
    spec.params ? spec : { ...spec, params: itemTail(options.itemParams, spec.itemId) },
    `actor[${index}]`,
  )));
  validateLinks(links, new Set(actors.map((spec) => spec.actorId ?? 0).filter((id) => id !== 0)));
  sections.push(
    int32(options.skyLevelNameIndex),
    int32(options.groundNameIndex),
    encodeLinks(links, FILE_VERSION),
    int32(0), // version 7 navigation blob
  );
  return {
    bytes: await seal(options.gameMode, FILE_VERSION, concat(sections)),
    actorCount: actors.length,
    mapSize,
    gameMode: options.gameMode,
    fileVersion: FILE_VERSION,
  };
}
