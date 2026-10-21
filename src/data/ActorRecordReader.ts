import type { ActorRecord } from "../api/contracts";

// 中文：UGCA/2 演员记录：16 字节头 + 每条 60 字节的定长记录。

// 中文：单条记录的布局常量，颜色三元组从第 48 字节开始。
export const UGCA_MAGIC = "UGCA";
export const UGCA_VERSION = 2;
export const UGCA_HEADER_SIZE = 16;
export const UGCA_RECORD_STRIDE = 60;
export const UGCA_COLOR_OFFSET = 48;
export const UGCA_FLAG_HAS_COLOR = 0x01;
export const UGCA_FLAG_MASK = UGCA_FLAG_HAS_COLOR;

export interface ActorHeader {
  count: number;
  stride: number;
}

// 中文：校验魔数/版本/步长与字节长度后返回记录数。
export function readActorHeader(buffer: ArrayBuffer): ActorHeader {
  if (buffer.byteLength < UGCA_HEADER_SIZE) throw new Error("UGCA artifact is truncated");
  const view = new DataView(buffer);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const version = view.getUint16(4, true);
  const headerSize = view.getUint16(6, true);
  const count = view.getUint32(8, true);
  const stride = view.getUint32(12, true);
  if (magic !== UGCA_MAGIC || version !== UGCA_VERSION || headerSize !== UGCA_HEADER_SIZE || stride !== UGCA_RECORD_STRIDE) {
    throw new Error("Unsupported UGCA/2 header");
  }
  if (count > Math.floor((Number.MAX_SAFE_INTEGER - UGCA_HEADER_SIZE) / stride)) throw new Error("UGCA count overflows");
  if (buffer.byteLength !== UGCA_HEADER_SIZE + count * stride) throw new Error("UGCA byte length does not match its header");
  return { count, stride };
}

// 中文：按索引解码一条记录，并拒绝非有限值与超范围颜色。
export function readActorRecord(buffer: ArrayBuffer, recordIndex: number): ActorRecord {
  const { count } = readActorHeader(buffer);
  if (!Number.isInteger(recordIndex) || recordIndex < 0 || recordIndex >= count) throw new Error("Actor record index is out of range");
  const view = new DataView(buffer);
  const offset = UGCA_HEADER_SIZE + recordIndex * UGCA_RECORD_STRIDE;
  const flags = view.getUint8(offset + 7);
  if (flags & ~UGCA_FLAG_MASK) throw new Error("Unsupported UGCA record flags");
  const floats = (offsetWithinRecord: number) => view.getFloat32(offset + offsetWithinRecord, true);
  const result: ActorRecord = {
    recordIndex,
    actorId: view.getInt32(offset, true),
    itemId: view.getUint16(offset + 4, true),
    transformMode: view.getUint8(offset + 6),
    position: [floats(8), floats(12), floats(16)],
    quaternion: [floats(20), floats(24), floats(28), floats(32)],
    scale: [floats(36), floats(40), floats(44)],
    color: [floats(UGCA_COLOR_OFFSET), floats(UGCA_COLOR_OFFSET + 4), floats(UGCA_COLOR_OFFSET + 8)],
    hasColor: (flags & UGCA_FLAG_HAS_COLOR) !== 0,
  };
  if ([...result.position, ...result.quaternion, ...result.scale].some((value) => !Number.isFinite(value))) {
    throw new Error("UGCA includes a non-finite transform");
  }
  if (result.color.some((value) => !Number.isFinite(value) || value < 0 || value > 1)) {
    throw new Error("UGCA includes a colour outside the unit range");
  }
  return result;
}
