// 中文：Actor 分块二进制编解码（V2 小端格式），染色为原始线性 float32。
import type { ActorRecord, ActorTransformCapabilities } from "./model";
import { isFiniteFloat32 } from "../editor/linearColor";

// 中文：分块魔数，刻意与旧版 JSON 原型区分，避免误读。
/** `CYACTR\0\n`: deliberately impossible to confuse with the former JSON prototype. */
export const ACTOR_CHUNK_MAGIC = Uint8Array.of(0x43, 0x59, 0x41, 0x43, 0x54, 0x52, 0x00, 0x0a);
export const ACTOR_CHUNK_BINARY_VERSION = 2 as const;
export const ACTOR_CHUNK_HEADER_BYTES = 20 as const;
export const ACTOR_CHUNK_MAX_ID_UTF8_BYTES = 1_024 as const;

// One-byte ID, no nativeId, mode-1 transform, null color, no params, capabilities.
const MIN_ACTOR_RECORD_BYTES = 59;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const ACTOR_FLAG_NATIVE_ID = 1 << 0;
const ACTOR_FLAGS_KNOWN = ACTOR_FLAG_NATIVE_ID;
const COLOR_FLAG_PRESENT = 1 << 0;
const COLOR_FLAGS_KNOWN = COLOR_FLAG_PRESENT;
const CAP_TRANSLATE = 1 << 0;
const CAP_ROTATE_X = 1 << 1;
const CAP_ROTATE_Y = 1 << 2;
const CAP_ROTATE_Z = 1 << 3;
const CAP_SCALE = 1 << 4;
const CAPABILITIES_KNOWN = CAP_TRANSLATE | CAP_ROTATE_X | CAP_ROTATE_Y | CAP_ROTATE_Z | CAP_SCALE;

export type ActorChunkCodecErrorKind = "malformed" | "quota";

// 中文：编解码错误，区分格式损坏（malformed）与超配额（quota）。
export class ActorChunkCodecError extends Error {
  constructor(readonly kind: ActorChunkCodecErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ActorChunkCodecError";
  }
}

// 中文：单块解码/编码的资源上限，全部必须为正的安全整数。
export interface ActorChunkCodecLimits {
  readonly maxActors: number;
  readonly maxBytes: number;
  readonly maxParamsPerActor: number;
  readonly maxIdUtf8Bytes?: number;
}

export interface DecodedActorChunk {
  readonly version: 1 | typeof ACTOR_CHUNK_BINARY_VERSION;
  readonly chunkIndex: number;
  readonly actors: readonly ActorRecord[];
}

function malformed(message: string, cause?: unknown): never {
  throw new ActorChunkCodecError("malformed", message, cause === undefined ? undefined : { cause });
}

function quota(message: string): never {
  throw new ActorChunkCodecError("quota", message);
}

function validateLimits(limits: ActorChunkCodecLimits): Required<ActorChunkCodecLimits> {
  const result = {
    ...limits,
    maxIdUtf8Bytes: limits.maxIdUtf8Bytes ?? ACTOR_CHUNK_MAX_ID_UTF8_BYTES,
  };
  for (const [name, value] of Object.entries(result)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`Invalid Actor chunk limit ${name}.`);
  }
  if (result.maxIdUtf8Bytes > 0xffff) throw new TypeError("Actor chunk UTF-8 ID limit exceeds uint16 capacity.");
  return result;
}

function nonnegativeSafeInteger(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) malformed(`${field} must be a non-negative safe integer.`);
  return value as number;
}

function finite(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) malformed(`${field} must be finite.`);
  return Object.is(value, -0) ? 0 : value;
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") malformed(`${field} must be boolean.`);
  return value;
}

function vector3(value: unknown, field: string): readonly [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) malformed(`${field} must contain three numbers.`);
  return [finite(value[0], `${field}[0]`), finite(value[1], `${field}[1]`), finite(value[2], `${field}[2]`)];
}

class Writer {
  private bytes: Uint8Array;
  private view: DataView;
  private offset = 0;

  constructor(private readonly maximum: number) {
    this.bytes = new Uint8Array(Math.min(maximum, 4_096));
    this.view = new DataView(this.bytes.buffer);
  }

  private reserve(length: number): void {
    if (!Number.isSafeInteger(length) || length < 0 || this.offset > this.maximum - length) {
      quota("Actor chunk exceeds its byte quota.");
    }
    const required = this.offset + length;
    if (required <= this.bytes.byteLength) return;
    let capacity = this.bytes.byteLength;
    while (capacity < required) capacity = Math.min(this.maximum, Math.max(required, capacity * 2));
    const expanded = new Uint8Array(capacity);
    expanded.set(this.bytes);
    this.bytes = expanded;
    this.view = new DataView(expanded.buffer);
  }

  u8(value: number): void {
    this.reserve(1);
    this.view.setUint8(this.offset, value);
    this.offset += 1;
  }

  u16(value: number): void {
    this.reserve(2);
    this.view.setUint16(this.offset, value, true);
    this.offset += 2;
  }

  u32(value: number): void {
    this.reserve(4);
    this.view.setUint32(this.offset, value, true);
    this.offset += 4;
  }

  u64(value: number): void {
    this.reserve(8);
    this.view.setBigUint64(this.offset, BigInt(value), true);
    this.offset += 8;
  }

  f64(value: number): void {
    this.reserve(8);
    this.view.setFloat64(this.offset, value, true);
    this.offset += 8;
  }

  f32(value: number): void {
    this.reserve(4);
    this.view.setFloat32(this.offset, value, true);
    this.offset += 4;
  }

  raw(value: Uint8Array): void {
    this.reserve(value.byteLength);
    this.bytes.set(value, this.offset);
    this.offset += value.byteLength;
  }

  finish(): Uint8Array {
    return this.bytes.slice(0, this.offset);
  }
}

class Reader {
  private readonly view: DataView;
  private offset = 0;

  constructor(private readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.byteLength - this.offset;
  }

  private take(length: number, field: string): number {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.remaining) {
      malformed(`Actor chunk is truncated while reading ${field}.`);
    }
    const start = this.offset;
    this.offset += length;
    return start;
  }

  u8(field: string): number {
    return this.view.getUint8(this.take(1, field));
  }

  u16(field: string): number {
    return this.view.getUint16(this.take(2, field), true);
  }

  u32(field: string): number {
    return this.view.getUint32(this.take(4, field), true);
  }

  u64(field: string): number {
    const value = this.view.getBigUint64(this.take(8, field), true);
    if (value > MAX_SAFE_BIGINT) malformed(`${field} exceeds JavaScript's safe-integer range.`);
    return Number(value);
  }

  f64(field: string): number {
    return finite(this.view.getFloat64(this.take(8, field), true), field);
  }

  f32(field: string): number {
    const value = this.view.getFloat32(this.take(4, field), true);
    if (!Number.isFinite(value)) malformed(`${field} must be finite.`);
    return value;
  }

  raw(length: number, field: string): Uint8Array {
    const start = this.take(length, field);
    return this.bytes.subarray(start, start + length);
  }
}

function encodeId(writer: Writer, id: unknown, field: string, maximum: number): void {
  if (typeof id !== "string" || id.length === 0 || id.length > 256 || id.includes("\0") || id !== id.normalize("NFC")) {
    malformed(`${field} must be a bounded, non-empty NFC string.`);
  }
  const bytes = new TextEncoder().encode(id);
  if (bytes.byteLength === 0 || bytes.byteLength > maximum) quota(`${field} exceeds its UTF-8 byte quota.`);
  writer.u16(bytes.byteLength);
  writer.raw(bytes);
}

function decodeId(reader: Reader, field: string, maximum: number): string {
  const length = reader.u16(`${field} length`);
  if (length === 0) malformed(`${field} must not be empty.`);
  if (length > maximum) quota(`${field} exceeds its UTF-8 byte quota.`);
  let id: string;
  try {
    id = new TextDecoder("utf-8", { fatal: true }).decode(reader.raw(length, field));
  } catch (error) {
    malformed(`${field} is not strict UTF-8.`, error);
  }
  if (id.length > 256 || id.includes("\0") || id !== id.normalize("NFC")) {
    malformed(`${field} is not a canonical bounded ID.`);
  }
  return id;
}

function capabilityFlags(value: ActorTransformCapabilities, field: string): number {
  if (!value || !Array.isArray(value.rotateAxes) || value.rotateAxes.length !== 3) {
    malformed(`${field} is malformed.`);
  }
  return (boolean(value.translate, `${field}.translate`) ? CAP_TRANSLATE : 0)
    | (boolean(value.rotateAxes[0], `${field}.rotateAxes[0]`) ? CAP_ROTATE_X : 0)
    | (boolean(value.rotateAxes[1], `${field}.rotateAxes[1]`) ? CAP_ROTATE_Y : 0)
    | (boolean(value.rotateAxes[2], `${field}.rotateAxes[2]`) ? CAP_ROTATE_Z : 0)
    | (boolean(value.scale, `${field}.scale`) ? CAP_SCALE : 0);
}

function decodeCapabilities(flags: number, field: string): ActorTransformCapabilities {
  if ((flags & ~CAPABILITIES_KNOWN) !== 0) malformed(`${field} contains reserved capability bits.`);
  return {
    translate: (flags & CAP_TRANSLATE) !== 0,
    rotateAxes: [
      (flags & CAP_ROTATE_X) !== 0,
      (flags & CAP_ROTATE_Y) !== 0,
      (flags & CAP_ROTATE_Z) !== 0,
    ],
    scale: (flags & CAP_SCALE) !== 0,
  };
}

function encodeActor(writer: Writer, actor: ActorRecord, index: number, limits: Required<ActorChunkCodecLimits>): void {
  const field = `actors[${index}]`;
  encodeId(writer, actor.id, `${field}.id`, limits.maxIdUtf8Bytes);
  writer.u8(actor.nativeId === undefined ? 0 : ACTOR_FLAG_NATIVE_ID);
  if (actor.nativeId !== undefined) writer.u64(nonnegativeSafeInteger(actor.nativeId, `${field}.nativeId`));
  writer.u64(nonnegativeSafeInteger(actor.itemId, `${field}.itemId`));
  writer.u64(nonnegativeSafeInteger(actor.actorId, `${field}.actorId`));

  const transform = actor.transform;
  writer.u8(transform.mode);
  if (transform.mode === 1) {
    for (const part of vector3(transform.cell, `${field}.transform.cell`)) writer.f64(part);
    writer.u64(nonnegativeSafeInteger(transform.rotationIndex, `${field}.transform.rotationIndex`));
  } else if (transform.mode === 2) {
    for (const part of vector3(transform.location, `${field}.transform.location`)) writer.f64(part);
    for (const part of vector3(transform.scale, `${field}.transform.scale`)) writer.f64(part);
    for (const part of vector3(transform.rotation, `${field}.transform.rotation`)) writer.f64(part);
  } else if (transform.mode === 3) {
    for (const part of vector3(transform.location, `${field}.transform.location`)) writer.f64(part);
    for (const part of vector3(transform.scale, `${field}.transform.scale`)) writer.f64(part);
  } else {
    malformed(`${field}.transform.mode is unsupported.`);
  }

  if (actor.color === null) {
    writer.u8(0);
  } else {
    if (!Array.isArray(actor.color) || actor.color.length !== 3) malformed(`${field}.color must be RGB or null.`);
    writer.u8(COLOR_FLAG_PRESENT);
    for (let colorIndex = 0; colorIndex < 3; colorIndex += 1) {
      const part = actor.color[colorIndex];
      if (!isFiniteFloat32(part)) malformed(`${field}.color[${colorIndex}] must be finite float32.`);
      writer.f32(part);
    }
  }

  if (!Array.isArray(actor.params) || actor.params.length > limits.maxParamsPerActor) {
    quota(`${field}.params exceeds its count quota.`);
  }
  writer.u32(actor.params.length);
  actor.params.forEach((value, paramIndex) => writer.f64(finite(value, `${field}.params[${paramIndex}]`)));
  writer.u8(capabilityFlags(actor.capabilities, `${field}.capabilities`));
}

function readVector3(reader: Reader, field: string): [number, number, number] {
  return [reader.f64(`${field}[0]`), reader.f64(`${field}[1]`), reader.f64(`${field}[2]`)];
}

function decodeActor(reader: Reader, index: number, limits: Required<ActorChunkCodecLimits>, version: 1 | 2): ActorRecord {
  const field = `actors[${index}]`;
  const id = decodeId(reader, `${field}.id`, limits.maxIdUtf8Bytes);
  const actorFlags = reader.u8(`${field}.flags`);
  if ((actorFlags & ~ACTOR_FLAGS_KNOWN) !== 0) malformed(`${field}.flags contains reserved bits.`);
  const nativeId = (actorFlags & ACTOR_FLAG_NATIVE_ID) !== 0 ? reader.u64(`${field}.nativeId`) : undefined;
  const itemId = reader.u64(`${field}.itemId`);
  const actorId = reader.u64(`${field}.actorId`);
  const mode = reader.u8(`${field}.transform.mode`);
  let transform: ActorRecord["transform"];
  if (mode === 1) {
    transform = {
      mode: 1,
      cell: readVector3(reader, `${field}.transform.cell`),
      rotationIndex: reader.u64(`${field}.transform.rotationIndex`),
    };
  } else if (mode === 2) {
    transform = {
      mode: 2,
      location: readVector3(reader, `${field}.transform.location`),
      scale: readVector3(reader, `${field}.transform.scale`),
      rotation: readVector3(reader, `${field}.transform.rotation`),
    };
  } else if (mode === 3) {
    transform = {
      mode: 3,
      location: readVector3(reader, `${field}.transform.location`),
      scale: readVector3(reader, `${field}.transform.scale`),
    };
  } else {
    malformed(`${field}.transform.mode is unsupported.`);
  }

  const colorFlags = reader.u8(`${field}.color flags`);
  if ((colorFlags & ~COLOR_FLAGS_KNOWN) !== 0) malformed(`${field}.color flags contain reserved bits.`);
  const colorChannel = (axis: number): number => version === 1
    ? Math.fround(reader.u8(`${field}.color[${axis}]`) / 255)
    : reader.f32(`${field}.color[${axis}]`);
  const color: [number, number, number] | null = (colorFlags & COLOR_FLAG_PRESENT) === 0
    ? null
    : [colorChannel(0), colorChannel(1), colorChannel(2)];
  const paramCount = reader.u32(`${field}.params count`);
  if (paramCount > limits.maxParamsPerActor) quota(`${field}.params exceeds its count quota.`);
  if (paramCount > Math.floor(reader.remaining / 8)) malformed(`${field}.params count exceeds the remaining chunk length.`);
  const params = Array.from({ length: paramCount }, (_, paramIndex) => reader.f64(`${field}.params[${paramIndex}]`));
  const capabilities = decodeCapabilities(reader.u8(`${field}.capabilities`), `${field}.capabilities`);
  return {
    id,
    ...(nativeId === undefined ? {} : { nativeId }),
    itemId,
    actorId,
    transform,
    color,
    params,
    capabilities,
  };
}

// 中文：输出确定性的小端 V2 Actor 分块字节。
/** Always encode the current little-endian Actor chunk format. */
export function encodeActorChunk(
  chunkIndex: number,
  actors: readonly ActorRecord[],
  rawLimits: ActorChunkCodecLimits,
): Uint8Array {
  const limits = validateLimits(rawLimits);
  if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 0xffff_ffff) {
    malformed("Actor chunk index must fit uint32.");
  }
  if (!Array.isArray(actors) || actors.length > limits.maxActors || actors.length > 0xffff_ffff) {
    quota("Actor chunk exceeds its Actor-count quota.");
  }
  const writer = new Writer(limits.maxBytes);
  writer.raw(ACTOR_CHUNK_MAGIC);
  writer.u16(ACTOR_CHUNK_BINARY_VERSION);
  writer.u16(0); // Header flags are reserved for an explicit future schema.
  writer.u32(chunkIndex);
  writer.u32(actors.length);
  actors.forEach((actor, index) => encodeActor(writer, actor, index, limits));
  return writer.finish();
}

/** Legacy RGB8 is accepted only when its enclosing schema explicitly selects V1. */
export function decodeActorChunk(
  bytes: Uint8Array,
  expectedChunkIndex: number,
  rawLimits: ActorChunkCodecLimits,
  expectedVersion: 1 | 2 = ACTOR_CHUNK_BINARY_VERSION,
): DecodedActorChunk {
  const limits = validateLimits(rawLimits);
  if (!(bytes instanceof Uint8Array)) malformed("Actor chunk must be bytes.");
  if (bytes.byteLength > limits.maxBytes) quota("Actor chunk exceeds its byte quota.");
  if (bytes.byteLength < ACTOR_CHUNK_HEADER_BYTES) malformed("Actor chunk header is truncated.");
  const reader = new Reader(bytes);
  const magic = reader.raw(ACTOR_CHUNK_MAGIC.byteLength, "magic");
  if (!ACTOR_CHUNK_MAGIC.every((value, index) => magic[index] === value)) malformed("Actor chunk magic is invalid.");
  const version = reader.u16("schema version");
  if ((expectedVersion !== 1 && expectedVersion !== 2) || version !== expectedVersion) {
    malformed(`Actor chunk binary schema ${version} does not match expected schema ${expectedVersion}.`);
  }
  const headerFlags = reader.u16("header flags");
  if (headerFlags !== 0) malformed("Actor chunk header contains reserved flags.");
  const chunkIndex = reader.u32("chunk index");
  if (chunkIndex !== expectedChunkIndex) malformed(`Actor chunk index ${chunkIndex} does not match ${expectedChunkIndex}.`);
  const actorCount = reader.u32("Actor count");
  if (actorCount > limits.maxActors) quota("Actor chunk exceeds its Actor-count quota.");
  if (actorCount > Math.floor(reader.remaining / MIN_ACTOR_RECORD_BYTES)) {
    malformed("Actor chunk Actor count exceeds the remaining chunk length.");
  }
  const actors = Array.from({ length: actorCount }, (_, index) => decodeActor(reader, index, limits, expectedVersion));
  if (reader.remaining !== 0) malformed(`Actor chunk has ${reader.remaining} trailing byte(s).`);
  const colorGrowth = version === 1 ? actors.reduce((total, actor) => total + (actor.color === null ? 0 : 9), 0) : 0;
  if (bytes.byteLength + colorGrowth > limits.maxBytes) {
    quota("Migrated Actor chunk exceeds its byte quota.");
  }
  return { version: expectedVersion, chunkIndex, actors };
}
