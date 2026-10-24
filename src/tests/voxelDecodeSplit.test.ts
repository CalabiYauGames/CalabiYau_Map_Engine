// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  UGCA_COLOR_OFFSET,
  UGCA_FLAG_HAS_COLOR,
  UGCA_HEADER_SIZE,
  UGCA_RECORD_STRIDE,
  UGCA_VERSION,
} from "../data/ActorRecordReader";
import {
  decodeActors,
  decodeActorScene,
  decodedActorTransferList,
  exactVoxelColorByte,
  isVoxelIdentityQuaternion,
} from "../workers/decodeActors";

interface FixtureActor {
  itemId: number;
  transformMode: number;
  position: [number, number, number];
  quaternion?: [number, number, number, number];
  scale?: [number, number, number];
  flags?: number;
  color?: [number, number, number];
}

function actorsFixture(actors: readonly FixtureActor[]): ArrayBuffer {
  const buffer = new ArrayBuffer(UGCA_HEADER_SIZE + actors.length * UGCA_RECORD_STRIDE);
  const view = new DataView(buffer);
  for (const [index, char] of Array.from("UGCA").entries()) view.setUint8(index, char.charCodeAt(0));
  view.setUint16(4, UGCA_VERSION, true);
  view.setUint16(6, UGCA_HEADER_SIZE, true);
  view.setUint32(8, actors.length, true);
  view.setUint32(12, UGCA_RECORD_STRIDE, true);
  actors.forEach((actor, index) => {
    const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
    view.setInt32(offset, index + 100, true);
    view.setUint16(offset + 4, actor.itemId, true);
    view.setUint8(offset + 6, actor.transformMode);
    view.setUint8(offset + 7, actor.flags ?? 0);
    const transform = [
      ...actor.position,
      ...(actor.quaternion ?? [0, 0, 0, 1]),
      ...(actor.scale ?? [1, 1, 1]),
    ];
    transform.forEach((value, component) => view.setFloat32(offset + 8 + component * 4, value, true));
    (actor.color ?? [1, 1, 1]).forEach((value, component) => {
      view.setFloat32(offset + UGCA_COLOR_OFFSET + component * 4, value, true);
    });
  });
  return buffer;
}

function largeVoxelGridFixture(count: number): ArrayBuffer {
  const buffer = new ArrayBuffer(UGCA_HEADER_SIZE + count * UGCA_RECORD_STRIDE);
  const view = new DataView(buffer);
  for (const [index, char] of Array.from("UGCA").entries()) view.setUint8(index, char.charCodeAt(0));
  view.setUint16(4, UGCA_VERSION, true);
  view.setUint16(6, UGCA_HEADER_SIZE, true);
  view.setUint32(8, count, true);
  view.setUint32(12, UGCA_RECORD_STRIDE, true);
  for (let index = 0; index < count; index += 1) {
    const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
    const cellX = index & 255;
    const cellY = Math.floor(index / 256) & 255;
    const cellZ = Math.floor(index / 65_536) * 16;
    view.setInt32(offset, index + 1, true);
    view.setUint16(offset + 4, 1, true);
    view.setUint8(offset + 6, 1);
    view.setFloat32(offset + 8, -(cellX + 0.5), true);
    view.setFloat32(offset + 12, cellZ, true);
    view.setFloat32(offset + 16, -(cellY + 0.5), true);
    view.setFloat32(offset + 32, 1, true);
    view.setFloat32(offset + 36, 1, true);
    view.setFloat32(offset + 40, 1, true);
    view.setFloat32(offset + 44, 1, true);
  }
  return buffer;
}

function scenePositionForCell(x: number, y: number, z: number): [number, number, number] {
  return [-(x + 0.5), z, -(y + 0.5)];
}

function ordinaryRecordIndexes(chunks: ReturnType<typeof decodeActors>): number[] {
  return chunks.flatMap((chunk) => Array.from(chunk.recordIndexes));
}

describe("voxel source decode split", () => {
  it("keeps the MOSA settings record out of ordinary and voxel scene output", () => {
    const visibleActor: FixtureActor = {
      itemId: 2,
      transformMode: 2,
      position: [4, 5, 6],
      scale: [1, 2, 3],
    };
    const decoded = decodeActorScene(actorsFixture([
      visibleActor,
      { itemId: 999, transformMode: 1, position: scenePositionForCell(32_000, 32_000, 32_000) },
      { itemId: 1, transformMode: 1, position: scenePositionForCell(2, 3, 4) },
    ]), null, [1, 999]);
    const expectedBounds = decodeActorScene(actorsFixture([visibleActor]), null, [1, 999]).chunks[0].bounds;

    expect(decoded.chunks).toHaveLength(1);
    expect(decoded.chunks[0].bounds).toEqual(expectedBounds);
    expect(Array.from(decoded.chunks[0].recordIndexes)).toEqual([0]);
    expect(Array.from(decoded.chunks[0].itemIds)).toEqual([2]);
    expect(decoded.voxelBatches).toHaveLength(1);
    expect(Array.from(decoded.voxelBatches[0].recordIndexes)).toEqual([2]);
    expect(Array.from(decoded.voxelBatches[0].itemIds)).toEqual([1]);
    expect([
      ...decoded.chunks.flatMap((chunk) => Array.from(chunk.itemIds)),
      ...decoded.voxelBatches.flatMap((batch) => Array.from(batch.itemIds)),
    ]).not.toContain(999);
  });

  it("accepts either sign of identity and leaves every real rotation ordinary", () => {
    const quarterTurn = Math.SQRT1_2;
    const arbitraryW = Math.sqrt(0.86);
    const decoded = decodeActorScene(actorsFixture([
      { itemId: 1, transformMode: 1, position: scenePositionForCell(0, 0, 0) },
      { itemId: 1, transformMode: 1, position: scenePositionForCell(1, 0, 0), quaternion: [0, 0, 0, -1] },
      { itemId: 1, transformMode: 1, position: scenePositionForCell(2, 0, 0), quaternion: [0.2, -0.3, 0.1, arbitraryW] },
      { itemId: 1, transformMode: 1, position: scenePositionForCell(3, 0, 0), quaternion: [0, 0, quarterTurn, quarterTurn] },
    ]), null, [1]);

    expect(ordinaryRecordIndexes(decoded.chunks).sort((left, right) => left - right)).toEqual([2, 3]);
    expect(decoded.voxelBatches.flatMap((batch) => Array.from(batch.recordIndexes))).toEqual([0, 1]);
    expect(isVoxelIdentityQuaternion([0, 0, 0, -1])).toBe(true);
    expect(isVoxelIdentityQuaternion([2e-5, -3e-5, 1e-5, -0.99996])).toBe(true);
    expect(isVoxelIdentityQuaternion([0, 0, quarterTurn, quarterTurn])).toBe(false);
  });

  it("keeps an identity cube ordinary when a rotated cube overlaps its cell", () => {
    const position = scenePositionForCell(4, 5, 6);
    const decoded = decodeActorScene(actorsFixture([
      { itemId: 1, transformMode: 1, position },
      { itemId: 1, transformMode: 1, position, quaternion: [0, Math.SQRT1_2, 0, Math.SQRT1_2] },
    ]), null, [1]);

    expect(ordinaryRecordIndexes(decoded.chunks).sort((left, right) => left - right)).toEqual([0, 1]);
    expect(decoded.voxelBatches).toEqual([]);
  });

  it("diverts only strict record candidates and never collapses a conflicting cell", () => {
    const buffer = actorsFixture([
      {
        itemId: 1,
        transformMode: 1,
        position: scenePositionForCell(-1, -17, 0),
        flags: UGCA_FLAG_HAS_COLOR,
        color: [64 / 255, 128 / 255, 1],
      },
      { itemId: 1, transformMode: 2, position: scenePositionForCell(1, 0, 0) },
      { itemId: 1, transformMode: 1, position: scenePositionForCell(2, 0, 0), scale: [2, 1, 1] },
      { itemId: 2, transformMode: 1, position: scenePositionForCell(3, 0, 0) },
      { itemId: 1, transformMode: 1, position: scenePositionForCell(4, 0, 0) },
      { itemId: 1, transformMode: 1, position: scenePositionForCell(4, 0, 0) },
      { itemId: 1, transformMode: 1, position: [-5.25, 0, -0.5] },
      { itemId: 1, transformMode: 1, position: scenePositionForCell(6, 0, 0) },
      {
        itemId: 1,
        transformMode: 1,
        position: scenePositionForCell(6, 0, 0),
        flags: UGCA_FLAG_HAS_COLOR,
        color: [2, 1, 1],
      },
    ]);

    const decoded = decodeActorScene(buffer, [1], [1]);
    const ordinary = ordinaryRecordIndexes(decoded.chunks).sort((left, right) => left - right);
    const diverted = decoded.voxelBatches.flatMap((batch) => Array.from(batch.recordIndexes));

    expect(ordinary).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(diverted).toEqual([0]);
    expect([...ordinary, ...diverted].sort((left, right) => left - right)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(new Set([...ordinary, ...diverted]).size).toBe(9);

    const [batch] = decoded.voxelBatches;
    expect(batch).toMatchObject({ key: "-1:-2:0", origin: [-16, -32, 0] });
    expect(Array.from(batch.cells)).toEqual([15, 15, 0]);
    expect(Array.from(batch.itemIds)).toEqual([1]);
    expect(Array.from(batch.colors)).toEqual([64, 128, 255]);
    expect(Array.from(batch.rotations)).toEqual([0]);
  });

  it("keeps every actor ordinary without an eligibility list", () => {
    const buffer = actorsFixture([
      { itemId: 1, transformMode: 1, position: scenePositionForCell(0, 0, 0) },
      { itemId: 2, transformMode: 2, position: [40, 0, 0], scale: [2, 3, 4] },
    ]);

    const ordinary = decodeActors(buffer, [1]);
    const split = decodeActorScene(buffer, [1], null);

    expect(split.chunks).toEqual(ordinary);
    expect(split.voxelBatches).toEqual([]);
  });

  it("keeps actor chunk first-sight order when its first record is diverted", () => {
    const decoded = decodeActorScene(actorsFixture([
      { itemId: 1, transformMode: 1, position: scenePositionForCell(0, 0, 0) },
      { itemId: 2, transformMode: 2, position: [64, 0, 0] },
      { itemId: 2, transformMode: 2, position: [-1, 0, -1] },
    ]), null, [1]);

    expect(decoded.chunks.map((chunk) => chunk.key)).toEqual(["-1:0:-1", "2:0:0"]);
    expect(decoded.chunks.map((chunk) => Array.from(chunk.recordIndexes))).toEqual([[2], [1]]);
    expect(decoded.voxelBatches.flatMap((batch) => Array.from(batch.recordIndexes))).toEqual([0]);
  });

  it("classifies a 100k-record grid with stable batch and record order", () => {
    const count = 100_000;
    const decoded = decodeActorScene(largeVoxelGridFixture(count), null, [1]);

    expect(decoded.chunks).toEqual([]);
    expect(decoded.voxelBatches[0]).toMatchObject({ key: "0:0:0", origin: [0, 0, 0] });
    expect(decoded.voxelBatches[0].recordIndexes[0]).toBe(0);
    expect(new Set(decoded.voxelBatches.map((batch) => batch.key)).size).toBe(decoded.voxelBatches.length);
    let decodedRecords = 0;
    let recordsStayOrdered = true;
    let largestLocalCell = 0;
    for (const batch of decoded.voxelBatches) {
      decodedRecords += batch.recordIndexes.length;
      for (let index = 1; index < batch.recordIndexes.length; index += 1) {
        if (batch.recordIndexes[index] <= batch.recordIndexes[index - 1]) recordsStayOrdered = false;
      }
      for (const localCell of batch.cells) largestLocalCell = Math.max(largestLocalCell, localCell);
    }
    expect(decodedRecords).toBe(count);
    expect(recordsStayOrdered).toBe(true);
    expect(largestLocalCell).toBeLessThanOrEqual(15);
  });

  it("includes every ordinary and voxel array in the Worker transfer list", () => {
    const decoded = decodeActorScene(actorsFixture([
      { itemId: 1, transformMode: 1, position: scenePositionForCell(0, 0, 0) },
      { itemId: 2, transformMode: 2, position: [1, 0, 0] },
    ]), null, [1]);
    const transfer = decodedActorTransferList(decoded);
    const expected = [
      ...decoded.chunks.flatMap((chunk) => [
        chunk.matrices.buffer,
        chunk.colors.buffer,
        chunk.recordIndexes.buffer,
        chunk.itemIds.buffer,
      ]),
      ...decoded.voxelBatches.flatMap((batch) => [
        batch.recordIndexes.buffer,
        batch.cells.buffer,
        batch.itemIds.buffer,
        batch.colors.buffer,
        batch.rotations.buffer,
      ]),
    ];

    expect(transfer).toHaveLength(expected.length);
    expect(new Set(transfer)).toEqual(new Set(expected));
  });

  it("preserves out-of-range and non-byte float32 dye on the ordinary path", () => {
    const colors: [number, number, number][] = [
      [1000000, -2, 0.25],
      [0.25, 0.5, 0.75],
      [64 / 255, 128 / 255, 1],
    ];
    const decoded = decodeActorScene(actorsFixture(colors.map((color, index) => ({
      itemId: 1,
      transformMode: 1,
      position: scenePositionForCell(index, 0, 0),
      flags: UGCA_FLAG_HAS_COLOR,
      color,
    }))), [1], [1]);
    expect(ordinaryRecordIndexes(decoded.chunks)).toEqual([0, 1]);
    expect(Array.from(decoded.chunks[0].colors)).toEqual(colors.slice(0, 2).flat().map(Math.fround));
    expect(Array.from(decoded.voxelBatches[0].recordIndexes)).toEqual([2]);
    expect(Array.from(decoded.voxelBatches[0].colors)).toEqual([64, 128, 255]);
  });

  it("packs only exactly representable normalized float32 bytes", () => {
    for (let byte = 0; byte < 256; byte += 1) {
      expect(exactVoxelColorByte(Math.fround(byte / 255))).toBe(byte);
    }
    for (const value of [-1, 0.25, 0.5, 1.5, NaN, Infinity]) {
      expect(exactVoxelColorByte(value)).toBe(-1);
    }
  });
});
