import { describe, expect, it } from "vitest";
import type { BlockBatch } from "../data/compileInWorker";
import {
  BinaryReader,
  decodeBuildResponse,
  encodeBuildRequest,
  WASM_PROTOCOL_VERSION,
} from "../data/ugc/wasmProtocol";

const options = {
  gameMode: 13,
  mapSize: 2,
  mapName: "",
  skyLevelNameIndex: 1,
  groundNameIndex: 0,
};

function payload(frame: Uint8Array): BinaryReader {
  const reader = new BinaryReader(frame.subarray(12));
  reader.readF64();
  reader.readF64();
  reader.readStringUtf16();
  reader.readF64();
  reader.readF64();
  return reader;
}

function block(colors = Float32Array.of(-2.5, 0.125, 65_536)): BlockBatch {
  return {
    kind: "blocks",
    cells: Uint16Array.of(1, 2, 3),
    itemIds: Uint16Array.of(1),
    colors,
    rotation: 0,
  };
}

describe("raw linear dye WASM boundary", () => {
  it("writes batch RGB as three float32 values rather than byte channels", () => {
    const frame = encodeBuildRequest({ target: "blank", batch: block(), options });
    expect(new DataView(frame.buffer).getUint16(4, true)).toBe(WASM_PROTOCOL_VERSION);
    const reader = payload(frame);
    expect(reader.readU32()).toBe(1);
    expect(reader.readU8()).toBe(1);
    expect(reader.readU32()).toBe(3);
    expect([reader.readU16(), reader.readU16(), reader.readU16()]).toEqual([1, 2, 3]);
    expect(reader.readU32()).toBe(3);
    expect([reader.readF32(), reader.readF32(), reader.readF32()]).toEqual([-2.5, 0.125, 65_536]);
    expect(reader.readU32()).toBe(1);
    expect(reader.readU16()).toBe(1);
    expect(reader.readF64()).toBe(0);
    expect(reader.readU32()).toBe(0);
    reader.finish();
  });

  it("retains fractional actor RGB for the core's final float32 conversion", () => {
    const color: [number, number, number] = [-0, 0.1, 1e20];
    const frame = encodeBuildRequest({
      target: "blank",
      actors: [{ transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 }, itemId: 1, color }],
      options,
    });
    const reader = payload(frame);
    expect(reader.readU32()).toBe(1);
    expect(reader.readU8()).toBe(1);
    for (let index = 0; index < 4; index += 1) expect(reader.readF64()).toBe(0);
    expect(reader.readF64()).toBe(1);
    expect(reader.readU8()).toBe(2);
    expect(Object.is(reader.readF64(), -0)).toBe(true);
    expect([reader.readF64(), reader.readF64()]).toEqual(color.slice(1));
  });

  it.each([NaN, Infinity, -Infinity, Number.MAX_VALUE, -Number.MAX_VALUE])(
    "rejects a non-finite or float32-overflowing new actor channel %s",
    (channel) => {
      expect(() => encodeBuildRequest({
        target: "blank",
        actors: [{
          transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
          itemId: 1,
          color: [channel, 1, 1],
        }],
        options,
      })).toThrow("finite float32");
    },
  );

  it.each([NaN, Infinity, -Infinity])("rejects a non-finite batch channel %s", (channel) => {
    expect(() => encodeBuildRequest({
      target: "blank",
      batch: block(Float32Array.of(channel, 1, 1)),
      options,
    })).toThrow("finite float32");
  });

  it("rejects old byte colour arrays instead of guessing their unit", () => {
    const legacy = { ...block(), colors: Uint8Array.of(255, 128, 0) } as unknown as BlockBatch;
    expect(() => encodeBuildRequest({ target: "blank", batch: legacy, options })).toThrow("Float32Array");
  });

  it("rejects the previous request protocol version", () => {
    const frame = encodeBuildRequest({ target: "blank", batch: block(), options });
    new DataView(frame.buffer).setUint16(4, 3, true);
    expect(() => decodeBuildResponse(frame)).toThrow("unsupported WASM protocol version 3");
  });
});
