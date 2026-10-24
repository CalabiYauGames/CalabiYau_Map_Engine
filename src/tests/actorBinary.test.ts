import { describe, expect, it } from "vitest";
import {
  readActorHeader,
  readActorRecord,
  UGCA_COLOR_OFFSET,
  UGCA_FLAG_HAS_COLOR,
  UGCA_HEADER_SIZE,
  UGCA_RECORD_STRIDE,
  UGCA_VERSION,
} from "../data/ActorRecordReader";

function fixture(flags = 0, color: [number, number, number] = [1, 1, 1]): ArrayBuffer {
  const buffer = new ArrayBuffer(UGCA_HEADER_SIZE + UGCA_RECORD_STRIDE);
  const view = new DataView(buffer);
  for (const [index, char] of Array.from("UGCA").entries()) view.setUint8(index, char.charCodeAt(0));
  view.setUint16(4, UGCA_VERSION, true);
  view.setUint16(6, UGCA_HEADER_SIZE, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, UGCA_RECORD_STRIDE, true);
  view.setInt32(16, 9, true);
  view.setUint16(20, 17, true);
  view.setUint8(22, 2);
  view.setUint8(23, flags);
  [1, 2, 3, 0, 0, 0, 1, 1, 1, 1].forEach((value, index) => view.setFloat32(24 + index * 4, value, true));
  color.forEach((value, index) => view.setFloat32(16 + UGCA_COLOR_OFFSET + index * 4, value, true));
  return buffer;
}

describe("UGCA reader", () => {
  it("reads an exact fixed record", () => {
    const buffer = fixture();
    expect(readActorHeader(buffer)).toEqual({ count: 1, stride: UGCA_RECORD_STRIDE });
    expect(readActorRecord(buffer, 0)).toMatchObject({ actorId: 9, itemId: 17, transformMode: 2, position: [1, 2, 3] });
  });

  it("reads the paint colour and its flag", () => {
    const record = readActorRecord(fixture(UGCA_FLAG_HAS_COLOR, [0.25, 0.5, 0.75]), 0);
    expect(record.hasColor).toBe(true);
    expect(record.color).toEqual([0.25, 0.5, 0.75]);
  });

  it("reports an unflagged record as having no colour", () => {
    const record = readActorRecord(fixture(), 0);
    expect(record.hasColor).toBe(false);
    expect(record.color).toEqual([1, 1, 1]);
  });

  it("rejects reserved flag bits", () => {
    expect(() => readActorRecord(fixture(0x02), 0)).toThrow("Unsupported UGCA record flags");
  });

  it("preserves negative, fractional and HDR float32 dye", () => {
    const record = readActorRecord(fixture(UGCA_FLAG_HAS_COLOR, [-2.5, 0.1, 1e20]), 0);
    expect(record.color).toEqual([-2.5, Math.fround(0.1), Math.fround(1e20)]);
    expect(record.hasColor).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity])("rejects a non-finite colour %s", (value) => {
    expect(() => readActorRecord(fixture(UGCA_FLAG_HAS_COLOR, [value, 0, 0]), 0)).toThrow("non-finite colour");
  });

  it("rejects old UGCA semantics instead of interpreting them as raw dye", () => {
    const buffer = fixture();
    new DataView(buffer).setUint16(4, 2, true);
    expect(() => readActorHeader(buffer)).toThrow("Unsupported UGCA/3 header");
  });

  it("rejects a UGCA/1 stride", () => {
    const buffer = fixture();
    new DataView(buffer).setUint32(12, 48, true);
    expect(() => readActorHeader(buffer)).toThrow("Unsupported UGCA/3 header");
  });

  it("rejects incorrect byte lengths", () => {
    expect(() => readActorHeader(new ArrayBuffer(16))).toThrow();
  });
});
