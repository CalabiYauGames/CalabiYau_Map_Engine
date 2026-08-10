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
 * The envelope follows `UGC_SaveMapFile`: serialize, zero-pad to the AES block,
 * SHA-1 the padded plaintext, derive the key from that digest, encrypt.
 */

import { aes256EcbEncrypt, expandKey } from "./aesEcb";
import { sha1Bytes } from "./hashes";
import { md5, toHex } from "./md5";
import { decryptUgcFile, parsePayload, DEFAULT_LIMITS, type ParseLimits } from "./parseData";
import { UgcMapError } from "./reader";
import type { UgcMap } from "./types";

const AES_BLOCK_SIZE = 16;
const FILE_VERSION = 7;
/** A mode 1 record: 8 transform + 2 + 4 + 8 + 4 + 12. */
const BLOCK_RECORD_SIZE = 38;
/** A mode 2 record: 1 + 36 transform + 2 + 4 + 8 + 4 + 12. */
const PLATE_RECORD_SIZE = 67;
const PARAM_COUNT = 3;
/** Bytes each transform mode occupies, mode byte included. */
const TRANSFORM_SIZE: Record<number, number> = { 1: 8, 2: 37, 3: 16 };
/** The first version whose actor record carries a length-prefixed parameter array. */
const MIN_EDITABLE_FILE_VERSION = 6;
/** `int32 actorCount` has to hold the result. */
const MAX_ACTOR_COUNT = 0x7fffffff;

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
 * plain unconnected block, and the three parameters are the paint colour the
 * renderer reads back in `encode.paintColor`.
 */
function writeActorTail(view: DataView, offset: number, itemId: number, colors: Uint8Array, index: number): void {
  view.setUint16(offset, itemId, true);
  view.setInt32(offset + 2, 0, true); // actorId
  view.setUint32(offset + 6, 0, true); // unknownValue, low half
  view.setUint32(offset + 10, 0, true); // unknownValue, high half
  view.setInt32(offset + 14, PARAM_COUNT, true);
  view.setFloat32(offset + 18, colors[index * 3] / 255, true);
  view.setFloat32(offset + 22, colors[index * 3 + 1] / 255, true);
  view.setFloat32(offset + 26, colors[index * 3 + 2] / 255, true);
}

/**
 * Encode grid blocks as mode 1 records.
 *
 * The compact transform is what the game writes for a plain placed block: the
 * six location bytes are the grid index split low/high, which is why the
 * planner works in cells rather than centimetres.
 */
function encodeBlocks(batch: BlockBatch, count: number): Uint8Array {
  const out = new Uint8Array(count * BLOCK_RECORD_SIZE);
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
    writeActorTail(view, offset + 8, batch.itemIds[index], batch.colors, index);
    offset += BLOCK_RECORD_SIZE;
  }
  return out;
}

/** Encode freely placed, scaled actors as mode 2 records. */
function encodePlates(batch: PlateBatch, count: number): Uint8Array {
  const out = new Uint8Array(count * PLATE_RECORD_SIZE);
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
    writeActorTail(view, offset + 37, batch.itemIds[index], batch.colors, index);
    offset += PLATE_RECORD_SIZE;
  }
  return out;
}

/** Encode freely placed actors that each carry their own scale, as mode 2. */
function encodeBoxes(batch: BoxBatch, count: number): Uint8Array {
  const out = new Uint8Array(count * PLATE_RECORD_SIZE);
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
    writeActorTail(view, offset + 37, batch.itemIds[index], batch.colors, index);
    offset += PLATE_RECORD_SIZE;
  }
  return out;
}

function encodeOne(batch: ActorBatch): { bytes: Uint8Array; count: number } {
  const count = blockCount(batch);
  if (batch.kind === "blocks") return { bytes: encodeBlocks(batch, count), count };
  if (batch.kind === "plates") return { bytes: encodePlates(batch, count), count };
  return { bytes: encodeBoxes(batch, count), count };
}

function encodeBatch(batches: ActorBatches): { bytes: Uint8Array; count: number } {
  const parts: Uint8Array[] = [];
  let count = 0;
  for (const batch of batchList(batches)) {
    const encoded = encodeOne(batch);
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
  const { bytes: actors, count } = encodeBatch(batch);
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
  limits: ParseLimits = DEFAULT_LIMITS,
): Promise<AppendResult> {
  const { bytes: actors, count } = encodeBatch(batch);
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
  /** Paint colour bytes, or null to write no parameters at all. */
  color: readonly [number, number, number] | null;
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
  /** Rewrites the leading three parameters; any beyond them survive. */
  color?: readonly [number, number, number];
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
}

export interface EditResult extends WrittenMap {
  sourceActorCount: number;
  deletedCount: number;
  editedCount: number;
  addedCount: number;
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
  if (spec.scale.some((axis) => axis === 0)) throw new UgcMapError(`${label} scale cannot be zero on any axis`);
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
 * Only the leading three are the dye; anything the source stored past them
 * belongs to the item and is carried through, because nothing here knows what
 * it means.
 */
function dyeParams(color: readonly [number, number, number], source: readonly number[], label: string): number[] {
  const dye = color.map((channel, axis) => requireInteger(channel, 0, 255, `${label} colour channel ${axis}`) / 255);
  return source.length > PARAM_COUNT ? [...dye, ...source.slice(PARAM_COUNT)] : dye;
}

function encodeActorSpec(spec: ActorSpec, label: string): Uint8Array {
  return concat([
    encodeTransformSpec(spec.transform, label),
    encodeActorTail(spec.itemId, spec.actorId ?? 0, 0n, spec.color === null ? [] : dyeParams(spec.color, [], label), label),
  ]);
}

/** Re-encode one source record with an edit applied, copying what it can. */
function editedRecord(map: UgcMap, edit: ActorEditSpec): Uint8Array {
  const source = map.actors[edit.index];
  const label = `edited actor[${edit.index}]`;
  const tail = encodeActorTail(
    edit.itemId ?? source.itemId,
    source.actorId,
    source.unknownValue,
    edit.color ? dyeParams(edit.color, source.params, label) : source.params,
    label,
  );
  // No transform in the edit means "keep these bytes". Re-deriving one from the
  // parsed values would be exact for modes 1 and 2, but mode 3's byte scale has
  // no home in `TransformSpec` at all, and copying is shorter than special-casing.
  const transform = edit.transform
    ? encodeTransformSpec(edit.transform, label)
    : map.plaintext.subarray(map.actorOffsets[edit.index], map.actorOffsets[edit.index] + TRANSFORM_SIZE[source.transform.mode]);
  return concat([transform, tail]);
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
  let count = 0;
  for (let index = 0; index < map.actors.length; index += 1) {
    if (deleted.has(index)) continue;
    const edit = edits.get(index);
    parts.push(edit ? editedRecord(map, edit) : map.plaintext.subarray(map.actorOffsets[index], map.actorOffsets[index + 1]));
    count += 1;
  }
  added.forEach((spec, ordinal) => {
    parts.push(encodeActorSpec(spec, `added actor[${ordinal}]`));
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
  sections.push(patchLevelIndices(map.plaintext.subarray(map.sections.actorsEnd, map.sections.logicalEnd), header));

  return {
    bytes: await seal(gameMode, map.header.fileVersion, concat(sections)),
    actorCount: count,
    sourceActorCount: map.actors.length,
    deletedCount: deleted.size,
    editedCount: edits.size,
    addedCount: added.length,
    mapSize,
    gameMode,
    fileVersion: map.header.fileVersion,
  };
}

/** Write a fresh map whose contents are exactly `actors`. */
export async function writeMapFromSpecs(
  actors: readonly ActorSpec[],
  options: BlankMapOptions = DEFAULT_BLANK_MAP,
): Promise<WrittenMap> {
  const mapSize = requireInteger(options.mapSize, 0, 0xff, "map size");
  const sections: Uint8Array[] = [serializeFString(options.mapName), Uint8Array.of(mapSize), int32(actors.length)];
  actors.forEach((spec, index) => sections.push(encodeActorSpec(spec, `actor[${index}]`)));
  sections.push(
    int32(options.skyLevelNameIndex),
    int32(options.groundNameIndex),
    int32(0), // connect actor ID map
    int32(0), // main-child actor ID map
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
