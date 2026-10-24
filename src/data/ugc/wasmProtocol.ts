import type { Bounds, MapLinks, SceneManifest } from "../../api/contracts";
import type {
  ArchiveEnvelopeKind,
  ActorBatch,
  ActorEditSpec,
  ActorSpec,
  BlankMapOptions,
  BuiltMap,
  CompiledMap,
  EditPlan,
  ItemParamTable,
  TransformSpec,
} from "../compileInWorker";

/**
 * Binary boundary between the worker and the UGC WASM module.
 *
 * Frames deliberately contain no JSON or property names. All fields are
 * sequential, little-endian values, and every variable-size field carries a
 * uint32 element count. Strings are UTF-16 code units rather than UTF-8 so a
 * JavaScript map name, including supplementary Unicode characters, crosses
 * without changing its code-unit representation.
 */

// 中文：帧编解码、批次序列化与响应解析的唯一实现。

const FRAME_MAGIC = Uint8Array.of(0x55, 0x47, 0x43, 0x57); // "UGCW"
// 中文：头部固定 12 字节：魔数 + 版本 + 帧类型 + flags + 负载长度。
const FRAME_HEADER_SIZE = 12;
const FRAME_VERSION = 4;
const WRITER_PAGE_SIZE = 64 * 1024;

export const WASM_PROTOCOL_VERSION = FRAME_VERSION;

// 中文：请求帧 0x0x，响应帧 0x8x，错误帧 0xff。
export const enum WasmFrameKind {
  CompileRequest = 0x01,
  BlankBatchRequest = 0x02,
  BlankActorsRequest = 0x03,
  AppendRequest = 0x04,
  EditRequest = 0x05,
  SealArchiveRequest = 0x06,
  OpenArchiveRequest = 0x07,
  CompileResponse = 0x81,
  BuildResponse = 0x82,
  BlobResponse = 0x83,
  ErrorResponse = 0xff,
}

const enum BatchKind {
  Blocks = 1,
  Plates = 2,
  Boxes = 3,
  OrientedBoxes = 4,
  AxisAligned = 5,
}

const DEFAULT_BLANK_OPTIONS: Readonly<BlankMapOptions> = {
  gameMode: 13,
  mapSize: 2,
  mapName: "UGCMap",
  skyLevelNameIndex: 1,
  groundNameIndex: 0,
};

const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** A paged writer avoids repeatedly reallocating a multi-megabyte batch. */
// 中文：按 64 KB 分页写入，避免大负载反复扩容。
export class BinaryWriter {
  private readonly chunks: Uint8Array[] = [];
  private readonly firstPage: Uint8Array;
  private page: Uint8Array;
  private view: DataView;
  private pageOffset = 0;
  private totalLength = 0;

  constructor() {
    this.page = new Uint8Array(WRITER_PAGE_SIZE);
    this.firstPage = this.page;
    this.view = new DataView(this.page.buffer);
  }

  get length(): number {
    return this.totalLength;
  }

  private require(size: number): void {
    if (size > WRITER_PAGE_SIZE) throw new RangeError(`scalar field is too large: ${size} bytes`);
    if (this.pageOffset + size <= this.page.length) return;
    this.flushPage();
  }

  private flushPage(): void {
    if (this.pageOffset > 0) this.chunks.push(this.page.subarray(0, this.pageOffset));
    this.page = new Uint8Array(WRITER_PAGE_SIZE);
    this.view = new DataView(this.page.buffer);
    this.pageOffset = 0;
  }

  private wrote(size: number): void {
    this.pageOffset += size;
    this.totalLength += size;
  }

  writeU8(value: number): void {
    this.require(1);
    this.view.setUint8(this.pageOffset, value);
    this.wrote(1);
  }

  writeU16(value: number): void {
    this.require(2);
    this.view.setUint16(this.pageOffset, value, true);
    this.wrote(2);
  }

  writeU32(value: number): void {
    requireCount(value, "uint32");
    this.require(4);
    this.view.setUint32(this.pageOffset, value, true);
    this.wrote(4);
  }

  writeI32(value: number): void {
    this.require(4);
    this.view.setInt32(this.pageOffset, value, true);
    this.wrote(4);
  }

  writeF32(value: number): void {
    this.require(4);
    this.view.setFloat32(this.pageOffset, value, true);
    this.wrote(4);
  }

  writeF64(value: number): void {
    this.require(8);
    this.view.setFloat64(this.pageOffset, value, true);
    this.wrote(8);
  }

  writeRaw(source: Uint8Array): void {
    let sourceOffset = 0;
    while (sourceOffset < source.length) {
      if (this.pageOffset === this.page.length) this.flushPage();
      const size = Math.min(source.length - sourceOffset, this.page.length - this.pageOffset);
      this.page.set(source.subarray(sourceOffset, sourceOffset + size), this.pageOffset);
      this.pageOffset += size;
      this.totalLength += size;
      sourceOffset += size;
    }
  }

  /** Patch a field in the fixed header, which always lives on the first page. */
  // 中文：用于回填头部里的负载长度，头部总在第一页。
  patchU32(offset: number, value: number): void {
    requireCount(value, "patched uint32");
    if (offset < 0 || offset + 4 > FRAME_HEADER_SIZE) throw new RangeError(`invalid header patch offset ${offset}`);
    new DataView(this.firstPage.buffer).setUint32(offset, value, true);
  }

  writeBytes(value: Uint8Array): void {
    this.writeU32(value.length);
    this.writeRaw(value);
  }

  writeStringUtf16(value: string): void {
    this.writeU32(value.length);
    for (let index = 0; index < value.length; index += 1) this.writeU16(value.charCodeAt(index));
  }

  writeU8Array(value: Uint8Array): void {
    this.writeU32(value.length);
    this.writeRaw(value);
  }

  writeU16Array(value: Uint16Array): void {
    this.writeU32(value.length);
    if (HOST_LITTLE_ENDIAN) {
      this.writeRaw(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      return;
    }
    for (const entry of value) this.writeU16(entry);
  }

  writeF32Array(value: Float32Array): void {
    this.writeU32(value.length);
    if (HOST_LITTLE_ENDIAN) {
      this.writeRaw(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      return;
    }
    for (const entry of value) this.writeF32(entry);
  }

  finish(): Uint8Array {
    const output = new Uint8Array(this.totalLength);
    let offset = 0;
    for (const chunk of this.chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }
    output.set(this.page.subarray(0, this.pageOffset), offset);
    return output;
  }
}

// 中文：带边界检查的顺序读取器，越界或截断直接抛错。
export class BinaryReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private cursor = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.cursor;
  }

  private require(size: number, label: string): number {
    if (!Number.isSafeInteger(size) || size < 0 || size > this.remaining) {
      throw new WasmProtocolError(`truncated ${label}: need ${size} bytes, have ${this.remaining}`);
    }
    const offset = this.cursor;
    this.cursor += size;
    return offset;
  }

  readU8(label = "uint8"): number {
    return this.view.getUint8(this.require(1, label));
  }

  readU16(label = "uint16"): number {
    return this.view.getUint16(this.require(2, label), true);
  }

  readU32(label = "uint32"): number {
    return this.view.getUint32(this.require(4, label), true);
  }

  readI32(label = "int32"): number {
    return this.view.getInt32(this.require(4, label), true);
  }

  readI64(label = "int64"): bigint {
    return this.view.getBigInt64(this.require(8, label), true);
  }

  readF32(label = "float32"): number {
    return this.view.getFloat32(this.require(4, label), true);
  }

  readF64(label = "float64"): number {
    return this.view.getFloat64(this.require(8, label), true);
  }

  readRaw(size: number, label = "bytes"): Uint8Array {
    const offset = this.require(size, label);
    return this.bytes.subarray(offset, offset + size);
  }

  readBytes(label = "byte array"): Uint8Array {
    return this.readRaw(this.readU32(`${label} length`), label);
  }

  readStringUtf16(label = "UTF-16 string"): string {
    const length = this.readU32(`${label} length`);
    if (length > Math.floor(this.remaining / 2)) {
      throw new WasmProtocolError(`truncated ${label}: need ${length} UTF-16 code units`);
    }
    const pieces: string[] = [];
    const units = new Uint16Array(Math.min(length, 8192));
    for (let start = 0; start < length; start += units.length) {
      const size = Math.min(units.length, length - start);
      for (let index = 0; index < size; index += 1) units[index] = this.readU16(label);
      pieces.push(String.fromCharCode(...units.subarray(0, size)));
    }
    return pieces.join("");
  }

  finish(label = "frame payload"): void {
    if (this.remaining !== 0) throw new WasmProtocolError(`${label} has ${this.remaining} trailing bytes`);
  }
}

// 中文：协议错误，保留错误码与两个 64 位细节值。
export class WasmProtocolError extends Error {
  readonly code?: number;
  readonly detailA?: bigint;
  readonly detailB?: bigint;

  constructor(message: string, code?: number, detailA?: bigint, detailB?: bigint) {
    super(message);
    this.name = "WasmProtocolError";
    this.code = code;
    this.detailA = detailA;
    this.detailB = detailB;
  }
}

type ActorBatches = ActorBatch | readonly ActorBatch[];
type ProtocolBlankOptions = Partial<BlankMapOptions> & { itemParams?: ItemParamTable };

// 中文：写入请求的四种目标形态：空白批次/空白演员/追加/编辑。
export type WasmBuildRequest =
  | {
      target: "blank";
      batch: ActorBatches;
      options?: ProtocolBlankOptions;
      itemParams?: ItemParamTable;
    }
  | {
      target: "blank";
      actors: readonly ActorSpec[];
      options?: ProtocolBlankOptions;
      itemParams?: ItemParamTable;
      links?: MapLinks;
    }
  | {
      target: "append";
      batch: ActorBatches;
      sourceBytes: Uint8Array;
      itemParams?: ItemParamTable;
    }
  | { target: "edit"; sourceBytes: Uint8Array; plan: EditPlan };

export interface CompileResponseContext {
  displayName: string;
  /** The source is retained by JS; returning it from WASM would copy it twice. */
  sourceBytes: Uint8Array;
}

function requireCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${label} does not fit a uint32: ${value}`);
  }
  return value;
}

function writeFrame(kind: WasmFrameKind, writePayload: (writer: BinaryWriter) => void): Uint8Array {
  const writer = new BinaryWriter();
  writer.writeRaw(FRAME_MAGIC);
  writer.writeU16(FRAME_VERSION);
  writer.writeU8(kind);
  writer.writeU8(0); // flags, reserved for backwards-compatible extensions
  writer.writeU32(0);
  writePayload(writer);
  writer.patchU32(8, writer.length - FRAME_HEADER_SIZE);
  return writer.finish();
}

function sourceView(source: Uint8Array | ArrayBuffer): Uint8Array {
  return source instanceof Uint8Array ? source : new Uint8Array(source);
}

// 如果你想知道原理或代码可以联系我主页的邮箱：[https://www.miyo.wiki](https://www.miyo.wiki)
// 中文：编译请求 = 显示名 + 源文件字节。
export function encodeCompileRequest(sourceBytes: Uint8Array | ArrayBuffer, displayName: string): Uint8Array {
  return writeFrame(WasmFrameKind.CompileRequest, (writer) => {
    writer.writeStringUtf16(displayName);
    writer.writeBytes(sourceView(sourceBytes));
  });
}

function archiveKindCode(kind: ArchiveEnvelopeKind): number {
  return kind === "cugc" ? 1 : 2;
}

function encodeArchiveRequest(
  frameKind: WasmFrameKind.SealArchiveRequest | WasmFrameKind.OpenArchiveRequest,
  kind: ArchiveEnvelopeKind,
  bytes: Uint8Array | ArrayBuffer,
): Uint8Array {
  return writeFrame(frameKind, (writer) => {
    writer.writeU8(archiveKindCode(kind));
    writer.writeBytes(sourceView(bytes));
  });
}

// 中文：归档加壳请求，类型码 1=cugc，2=ugcp。
export function encodeSealArchiveRequest(
  kind: ArchiveEnvelopeKind,
  zip: Uint8Array | ArrayBuffer,
): Uint8Array {
  return encodeArchiveRequest(WasmFrameKind.SealArchiveRequest, kind, zip);
}

// 中文：归档解壳请求，格式与加壳对称。
export function encodeOpenArchiveRequest(
  kind: ArchiveEnvelopeKind,
  envelope: Uint8Array | ArrayBuffer,
): Uint8Array {
  return encodeArchiveRequest(WasmFrameKind.OpenArchiveRequest, kind, envelope);
}

// 中文：按 target 选择帧类型，再将对应负载顺序写出。
export function encodeBuildRequest(request: WasmBuildRequest): Uint8Array {
  if (request.target === "edit") {
    return writeFrame(WasmFrameKind.EditRequest, (writer) => {
      writer.writeBytes(request.sourceBytes);
      writeEditPlan(writer, request.plan);
    });
  }
  if (request.target === "append") {
    return writeFrame(WasmFrameKind.AppendRequest, (writer) => {
      writer.writeBytes(request.sourceBytes);
      writeBatches(writer, request.batch);
      writeItemParams(writer, request.itemParams);
    });
  }
  const options = resolvedBlankOptions(request.options);
  const itemParams = request.itemParams ?? request.options?.itemParams;
  if ("batch" in request) {
    return writeFrame(WasmFrameKind.BlankBatchRequest, (writer) => {
      writeBlankOptions(writer, options);
      writeBatches(writer, request.batch);
      writeItemParams(writer, itemParams);
    });
  }
  return writeFrame(WasmFrameKind.BlankActorsRequest, (writer) => {
    writeBlankOptions(writer, options);
    writeActors(writer, request.actors);
    writeItemParams(writer, itemParams);
    writeLinks(writer, request.links ?? { pairs: [], groups: [] });
  });
}

function resolvedBlankOptions(options: ProtocolBlankOptions | undefined): BlankMapOptions {
  return {
    gameMode: options?.gameMode ?? DEFAULT_BLANK_OPTIONS.gameMode,
    mapSize: options?.mapSize ?? DEFAULT_BLANK_OPTIONS.mapSize,
    mapName: options?.mapName ?? DEFAULT_BLANK_OPTIONS.mapName,
    skyLevelNameIndex: options?.skyLevelNameIndex ?? DEFAULT_BLANK_OPTIONS.skyLevelNameIndex,
    groundNameIndex: options?.groundNameIndex ?? DEFAULT_BLANK_OPTIONS.groundNameIndex,
  };
}

function writeBlankOptions(writer: BinaryWriter, options: BlankMapOptions): void {
  writer.writeF64(options.gameMode);
  writer.writeF64(options.mapSize);
  writer.writeStringUtf16(options.mapName);
  writer.writeF64(options.skyLevelNameIndex);
  writer.writeF64(options.groundNameIndex);
}

function asBatchList(batches: ActorBatches): readonly ActorBatch[] {
  return Array.isArray(batches) ? (batches as readonly ActorBatch[]) : [batches as ActorBatch];
}

function writeBatches(writer: BinaryWriter, batches: ActorBatches): void {
  // 中文：批次以 kind 单字节开头，后面是长度前缀的并行数组。
  const list = asBatchList(batches);
  writer.writeU32(list.length);
  for (const batch of list) {
    if (batch.kind === "blocks") {
      writer.writeU8(BatchKind.Blocks);
      writer.writeU16Array(batch.cells);
      writeColors(writer, batch.colors);
      writer.writeU16Array(batch.itemIds);
      writer.writeF64(batch.rotation);
      continue;
    }
    if (batch.kind === "plates") {
      writer.writeU8(BatchKind.Plates);
      writer.writeF32Array(batch.positions);
      writeColors(writer, batch.colors);
      writer.writeU16Array(batch.itemIds);
      writeNumber3(writer, batch.scale);
      writeNumber3(writer, batch.rotation);
      continue;
    }
    if (batch.kind === "oriented-boxes") {
      writer.writeU8(BatchKind.OrientedBoxes);
      writer.writeF32Array(batch.positions);
      writer.writeF32Array(batch.scales);
      writer.writeF32Array(batch.rotations);
      writeColors(writer, batch.colors);
      writer.writeU16Array(batch.itemIds);
      continue;
    }
    if (batch.kind === "axis-aligned") {
      writer.writeU8(BatchKind.AxisAligned);
      writer.writeF32Array(batch.positions);
      writer.writeU8Array(batch.scales);
      writeColors(writer, batch.colors);
      writer.writeU16Array(batch.itemIds);
      continue;
    }
    writer.writeU8(BatchKind.Boxes);
    writer.writeF32Array(batch.positions);
    writer.writeF32Array(batch.scales);
    writeColors(writer, batch.colors);
    writer.writeU16Array(batch.itemIds);
    writeNumber3(writer, batch.rotation);
  }
}

function writeColors(writer: BinaryWriter, colors: Float32Array): void {
  if (!(colors instanceof Float32Array)) throw new TypeError("batch colours must be Float32Array");
  for (const value of colors) requireColorChannel(value);
  writer.writeF32Array(colors);
}

function requireColorChannel(value: number): void {
  if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
    throw new RangeError("linear colour must fit a finite float32");
  }
}

function writeColor(writer: BinaryWriter, color: readonly [number, number, number]): void {
  for (const value of color) requireColorChannel(value);
  writeNumber3(writer, color);
}

function writeItemParams(writer: BinaryWriter, table: ItemParamTable | undefined): void {
  const entries = Object.entries(table ?? {}).map(([key, values]) => [Number(key), key, values] as const);
  entries.sort((left, right) => left[0] - right[0] || left[1].localeCompare(right[1]));
  writer.writeU32(entries.length);
  for (const [itemId, , values] of entries) {
    writer.writeF64(itemId);
    writer.writeU32(values.length);
    for (const value of values) writer.writeF64(value);
  }
}

function writeActors(writer: BinaryWriter, actors: readonly ActorSpec[]): void {
  writer.writeU32(actors.length);
  for (const actor of actors) writeActor(writer, actor);
}

function writeActor(writer: BinaryWriter, actor: ActorSpec): void {
  writeTransform(writer, actor.transform);
  writer.writeF64(actor.itemId);
  if (actor.rawParamBits !== undefined && (actor.color !== null || actor.params !== undefined)) {
    throw new RangeError("raw actor parameters cannot be combined with dye or custom parameters");
  }
  const mask = (actor.actorId !== undefined ? 1 : 0)
    | (actor.color !== null ? 2 : 0)
    | (actor.params !== undefined ? 4 : 0)
    | (actor.rawParamBits !== undefined ? 8 : 0);
  writer.writeU8(mask);
  if (actor.actorId !== undefined) writer.writeF64(actor.actorId);
  if (actor.color !== null) writeColor(writer, actor.color);
  if (actor.params !== undefined) writeNumberList(writer, actor.params);
  if (actor.rawParamBits !== undefined) writeU32List(writer, actor.rawParamBits);
}

function writeTransform(writer: BinaryWriter, transform: TransformSpec): void {
  writer.writeU8(transform.mode);
  if (transform.mode === 1) {
    writeNumber3(writer, transform.cell);
    writer.writeF64(transform.rotationIndex);
    return;
  }
  if (transform.mode === 2) {
    writeNumber3(writer, transform.location);
    writeNumber3(writer, transform.scale);
    writeNumber3(writer, transform.rotation);
    return;
  }
  writer.writeF32(transform.location[0]);
  writer.writeF32(transform.location[1]);
  writer.writeF32(transform.location[2]);
  for (let axis = 0; axis < transform.scale.length; axis += 1) {
    const value = transform.scale[axis];
    if (!Number.isInteger(value) || value < 0 || value > 0xff) {
      throw new RangeError(`mode 3 scale axis ${axis} does not fit a uint8 integer: ${value}`);
    }
    writer.writeU8(value);
  }
}

function writeNumber3(writer: BinaryWriter, values: readonly [number, number, number]): void {
  writer.writeF64(values[0]);
  writer.writeF64(values[1]);
  writer.writeF64(values[2]);
}

function writeNumberList(writer: BinaryWriter, values: readonly number[]): void {
  writer.writeU32(values.length);
  for (const value of values) writer.writeF64(value);
}

function writeU32List(writer: BinaryWriter, values: readonly number[]): void {
  writer.writeU32(values.length);
  for (const value of values) writer.writeU32(value);
}

function writeLinks(writer: BinaryWriter, links: MapLinks): void {
  writer.writeU32(links.pairs.length);
  for (const [first, second] of links.pairs) {
    writer.writeF64(first);
    writer.writeF64(second);
  }
  writer.writeU32(links.groups.length);
  for (const group of links.groups) {
    writer.writeF64(group.main);
    writeNumberList(writer, group.children);
  }
}

function writeEditPlan(writer: BinaryWriter, plan: EditPlan): void {
  const mask =
    (plan.deleted !== undefined ? 1 : 0) |
    (plan.edited !== undefined ? 2 : 0) |
    (plan.added !== undefined ? 4 : 0) |
    (plan.header !== undefined ? 8 : 0) |
    (plan.links !== undefined ? 16 : 0);
  writer.writeU8(mask);
  if (plan.deleted !== undefined) writeNumberList(writer, plan.deleted);
  if (plan.edited !== undefined) writeActorEdits(writer, plan.edited);
  if (plan.added !== undefined) writeActors(writer, plan.added);
  if (plan.header !== undefined) writeHeaderPatch(writer, plan.header);
  if (plan.links !== undefined) writeLinks(writer, plan.links);
}

function writeActorEdits(writer: BinaryWriter, edits: readonly ActorEditSpec[]): void {
  writer.writeU32(edits.length);
  for (const edit of edits) {
    writer.writeF64(edit.index);
    if (edit.rawParamBits !== undefined && (edit.color !== undefined || edit.params !== undefined)) {
      throw new RangeError("raw actor parameters cannot be combined with dye or custom parameters");
    }
    const mask =
      (edit.transform !== undefined ? 1 : 0) |
      (edit.itemId !== undefined ? 2 : 0) |
      (edit.actorId !== undefined ? 4 : 0) |
      (edit.color !== undefined ? 8 : 0) |
      (edit.params !== undefined ? 16 : 0) |
      (edit.rawParamBits !== undefined ? 32 : 0);
    writer.writeU8(mask);
    if (edit.transform !== undefined) writeTransform(writer, edit.transform);
    if (edit.itemId !== undefined) writer.writeF64(edit.itemId);
    if (edit.actorId !== undefined) writer.writeF64(edit.actorId);
    if (edit.color !== undefined) writeColor(writer, edit.color);
    if (edit.params !== undefined) writeNumberList(writer, edit.params);
    if (edit.rawParamBits !== undefined) writeU32List(writer, edit.rawParamBits);
  }
}

function writeHeaderPatch(writer: BinaryWriter, patch: NonNullable<EditPlan["header"]>): void {
  const mask =
    (patch.gameMode !== undefined ? 1 : 0) |
    (patch.mapName !== undefined ? 2 : 0) |
    (patch.mapSize !== undefined ? 4 : 0) |
    (patch.skyLevelNameIndex !== undefined ? 8 : 0) |
    (patch.groundNameIndex !== undefined ? 16 : 0);
  writer.writeU8(mask);
  if (patch.gameMode !== undefined) writer.writeF64(patch.gameMode);
  if (patch.mapName !== undefined) writer.writeStringUtf16(patch.mapName);
  if (patch.mapSize !== undefined) writer.writeF64(patch.mapSize);
  if (patch.skyLevelNameIndex !== undefined) writer.writeF64(patch.skyLevelNameIndex);
  if (patch.groundNameIndex !== undefined) writer.writeF64(patch.groundNameIndex);
}

interface ReadFrame {
  kind: WasmFrameKind;
  payload: BinaryReader;
}

function readFrame(frame: Uint8Array | ArrayBuffer): ReadFrame {
  // 中文：校验魔数、版本、flags 与负载长度，全部匹配才继续解析。
  const bytes = sourceView(frame);
  if (bytes.length < FRAME_HEADER_SIZE) throw new WasmProtocolError(`WASM frame is only ${bytes.length} bytes`);
  for (let index = 0; index < FRAME_MAGIC.length; index += 1) {
    if (bytes[index] !== FRAME_MAGIC[index]) throw new WasmProtocolError("invalid WASM frame magic");
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, FRAME_HEADER_SIZE);
  const version = header.getUint16(4, true);
  if (version !== FRAME_VERSION) throw new WasmProtocolError(`unsupported WASM protocol version ${version}`);
  const kind = header.getUint8(6) as WasmFrameKind;
  const flags = header.getUint8(7);
  if (flags !== 0) throw new WasmProtocolError(`unsupported WASM frame flags 0x${flags.toString(16)}`);
  const payloadLength = header.getUint32(8, true);
  if (payloadLength !== bytes.length - FRAME_HEADER_SIZE) {
    throw new WasmProtocolError(`WASM payload length is ${payloadLength}, frame contains ${bytes.length - FRAME_HEADER_SIZE}`);
  }
  return { kind, payload: new BinaryReader(bytes.subarray(FRAME_HEADER_SIZE)) };
}

function requireResponse(frame: Uint8Array | ArrayBuffer, expected: WasmFrameKind): BinaryReader {
  const { kind, payload } = readFrame(frame);
  if (kind === WasmFrameKind.ErrorResponse) throw readError(payload);
  if (kind !== expected) {
    throw new WasmProtocolError(`expected WASM response 0x${expected.toString(16)}, got 0x${kind.toString(16)}`);
  }
  return payload;
}

const WASM_ERROR_MESSAGES: Readonly<Record<number, string>> = {
  1: "WASM request frame is invalid",
  2: "WASM protocol version is unsupported",
  3: "WASM operation is unsupported",
  4: "UGC source file is invalid",
  5: "UGC file version is unsupported",
  6: "UGC file integrity check failed",
  7: "UGC parse limit was exceeded",
  8: "UGC payload is invalid",
  9: "UGC build request is invalid",
  10: "UGC compiler failed internally",
};

function readError(reader: BinaryReader): WasmProtocolError {
  const code = reader.readU16("error code");
  const detailA = reader.readI64("error detail A");
  const detailB = reader.readI64("error detail B");
  reader.finish("error response");
  const message = WASM_ERROR_MESSAGES[code] ?? "UGC WASM operation failed";
  return new WasmProtocolError(`${message} (code ${code}, details ${detailA}/${detailB})`, code, detailA, detailB);
}

function rawHash(reader: BinaryReader, label: string): string {
  let result = "";
  for (const value of reader.readRaw(32, label)) result += value.toString(16).padStart(2, "0");
  return result;
}

function readBounds(reader: BinaryReader, label: string): Bounds {
  return {
    min: [reader.readF64(`${label}.min.x`), reader.readF64(`${label}.min.y`), reader.readF64(`${label}.min.z`)],
    max: [reader.readF64(`${label}.max.x`), reader.readF64(`${label}.max.y`), reader.readF64(`${label}.max.z`)],
  };
}

/** Response links use signed int32 IDs, matching the source record's `Ord`. */
function readLinks(reader: BinaryReader): MapLinks {
  const pairs = Array.from({ length: reader.readU32("pair count") }, () =>
    [reader.readI32("pair first ID"), reader.readI32("pair second ID")] as [number, number],
  );
  const groups = Array.from({ length: reader.readU32("group count") }, () => {
    const main = reader.readI32("group main ID");
    const children = Array.from({ length: reader.readU32("group child count") }, () => reader.readI32("group child ID"));
    return { main, children };
  });
  return { pairs, groups };
}

function readCustomParams(reader: BinaryReader): SceneManifest["customParams"] {
  return Array.from({ length: reader.readU32("custom parameter actor count") }, () => {
    const index = reader.readU32("custom parameter actor index");
    const encoding = reader.readU8("custom parameter encoding");
    const count = reader.readU32("custom parameter count");
    if (encoding === 0) {
      return {
        index,
        values: Array.from({ length: count }, () => reader.readF32("custom parameter")),
      };
    }
    if (encoding === 1) {
      return {
        index,
        values: Array.from({ length: count }, () => reader.readU32("raw custom parameter word")),
        encoding: "float32-bits" as const,
      };
    }
    throw new WasmProtocolError(`unsupported custom parameter encoding ${encoding}`);
  });
}

// 中文：解析清单、演员/导航网格产物、哈希与包围盒。
export function decodeCompileResponse(
  frame: Uint8Array | ArrayBuffer,
  context: CompileResponseContext,
): CompiledMap {
  const reader = requireResponse(frame, WasmFrameKind.CompileResponse);
  const gameMode = reader.readU8("game mode");
  const fileVersion = reader.readI32("file version");
  const mapSize = reader.readU8("map size");
  const actorCount = reader.readU32("actor count");
  const distinctItemIdCount = reader.readU32("distinct item ID count");
  const tileCount = reader.readU32("navmesh tile count");
  const triangleCount = reader.readU32("navmesh triangle count");
  const skyLevelNameIndex = reader.readI32("sky level index");
  const groundNameIndex = reader.readI32("ground index");
  const sourceSha256 = rawHash(reader, "source SHA-256");
  const sceneKey = rawHash(reader, "scene key");
  const actorsSha256 = rawHash(reader, "actor artifact SHA-256");
  const navmeshSha256 = rawHash(reader, "navmesh artifact SHA-256");
  const mapName = reader.readStringUtf16("map name");
  const actorOrigins = readBounds(reader, "actor origin bounds");
  const actorsBounds = readBounds(reader, "actor bounds");
  const sceneBounds = readBounds(reader, "scene bounds");
  const navBoundsTag = reader.readU8("navmesh bounds presence");
  if (navBoundsTag > 1) throw new WasmProtocolError(`invalid navmesh bounds presence ${navBoundsTag}`);
  const navmeshBounds = navBoundsTag === 1 ? readBounds(reader, "navmesh bounds") : null;
  const links = readLinks(reader);
  const customParams = readCustomParams(reader);
  const actorsBytes = reader.readBytes("actor artifact").slice();
  const navmeshBytes = reader.readBytes("navmesh artifact").slice();
  reader.finish("compile response");

  const manifestUrl = `memory://scene/${sceneKey}/manifest.json`;
  const manifest: SceneManifest = {
    schemaVersion: 1,
    sceneKey,
    sourceSha256,
    mapName,
    displayName: context.displayName,
    gameMode,
    fileVersion,
    mapSize,
    skyLevelNameIndex,
    groundNameIndex,
    actorCount,
    distinctItemIdCount,
    links,
    customParams,
    coordinateSystem: {
      world: "right-handed-y-up-meter",
      actors: "actor-to-three-v1",
      navmesh: "detour-to-three-v1",
    },
    bounds: {
      actorOrigins,
      actors: actorsBounds,
      navmesh: navmeshBounds,
      scene: sceneBounds,
    },
    actors: {
      url: "actors.bin",
      format: "UGCA/3",
      count: actorCount,
      stride: 60,
      byteLength: actorsBytes.byteLength,
      sha256: actorsSha256,
    },
    navmesh: {
      url: "navmesh.bin",
      format: "UGCN/1",
      tileCount,
      triangleCount,
      stride: 44,
      byteLength: navmeshBytes.byteLength,
      sha256: navmeshSha256,
    },
  };

  return {
    importedMap: {
      id: sourceSha256.slice(0, 16),
      name: context.displayName,
      sourceSha256,
      sceneKey,
      revision: 0,
      manifestUrl,
      dataExportSupported: true,
    },
    loadedScene: {
      manifestUrl,
      manifest,
      actors: exactArrayBuffer(actorsBytes),
      navmesh: exactArrayBuffer(navmeshBytes),
    },
    sourceBytes: context.sourceBytes,
  };
}

function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

function optionalCount(value: number, label: string): number | undefined {
  if (value === -1) return undefined;
  if (value < 0) throw new WasmProtocolError(`${label} has invalid sentinel ${value}`);
  return value;
}

export function decodeBuildResponse(frame: Uint8Array | ArrayBuffer): BuiltMap {
  // 中文：计数字段用 -1 表示该项不适用。
  const reader = requireResponse(frame, WasmFrameKind.BuildResponse);
  const actorCount = reader.readU32("actor count");
  const mapSize = reader.readI32("map size");
  const gameMode = reader.readU8("game mode");
  const fileVersion = reader.readI32("file version");
  const sourceActorCount = optionalCount(reader.readI32("source actor count"), "source actor count");
  const deletedCount = optionalCount(reader.readI32("deleted count"), "deleted count");
  const editedCount = optionalCount(reader.readI32("edited count"), "edited count");
  const addedCount = optionalCount(reader.readI32("added count"), "added count");
  const repairedCount = optionalCount(reader.readI32("repaired count"), "repaired count");
  const pairCount = optionalCount(reader.readI32("pair count"), "pair count");
  const groupCount = optionalCount(reader.readI32("group count"), "group count");
  const bytes = reader.readBytes("written map").slice();
  reader.finish("build response");
  return {
    bytes,
    actorCount,
    mapSize,
    gameMode,
    fileVersion,
    ...(sourceActorCount === undefined ? {} : { sourceActorCount }),
    ...(deletedCount === undefined ? {} : { deletedCount }),
    ...(editedCount === undefined ? {} : { editedCount }),
    ...(addedCount === undefined ? {} : { addedCount }),
    ...(repairedCount === undefined ? {} : { repairedCount }),
    ...(pairCount === undefined ? {} : { pairCount }),
    ...(groupCount === undefined ? {} : { groupCount }),
  };
}

// 中文：解析加壳/解壳后返回的字节块。
export function decodeBlobResponse(frame: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  const reader = requireResponse(frame, WasmFrameKind.BlobResponse);
  const bytes = reader.readBytes("archive envelope result").slice();
  reader.finish("archive envelope response");
  return bytes;
}
