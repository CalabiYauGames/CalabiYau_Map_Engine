import { Matrix4, Quaternion, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import {
  UGCA_COLOR_OFFSET,
  UGCA_FLAG_HAS_COLOR,
  UGCA_HEADER_SIZE,
  UGCA_RECORD_STRIDE,
  UGCA_VERSION,
} from "../data/ActorRecordReader";
import { decodeActors } from "../workers/decodeActors";

interface FixtureActor {
  itemId?: number;
  position: [number, number, number];
  quaternion?: [number, number, number, number];
  scale?: [number, number, number];
  flags?: number;
  color?: [number, number, number];
}

function actorsFixture(actors: FixtureActor[]): ArrayBuffer {
  const buffer = new ArrayBuffer(UGCA_HEADER_SIZE + actors.length * UGCA_RECORD_STRIDE);
  const view = new DataView(buffer);
  for (const [index, char] of Array.from("UGCA").entries()) view.setUint8(index, char.charCodeAt(0));
  view.setUint16(4, UGCA_VERSION, true);
  view.setUint16(6, UGCA_HEADER_SIZE, true);
  view.setUint32(8, actors.length, true);
  view.setUint32(12, UGCA_RECORD_STRIDE, true);
  actors.forEach((actor, index) => {
    const offset = UGCA_HEADER_SIZE + index * UGCA_RECORD_STRIDE;
    view.setInt32(offset, index + 1, true);
    view.setUint16(offset + 4, actor.itemId ?? index + 10, true);
    view.setUint8(offset + 7, actor.flags ?? 0);
    const transform = [...actor.position, ...(actor.quaternion ?? [0, 0, 0, 1]), ...(actor.scale ?? [1, 1, 1])];
    transform.forEach((value, transformIndex) => view.setFloat32(offset + 8 + transformIndex * 4, value, true));
    (actor.color ?? [1, 1, 1]).forEach((value, colorIndex) => {
      view.setFloat32(offset + UGCA_COLOR_OFFSET + colorIndex * 4, value, true);
    });
  });
  return buffer;
}

function colorOf(chunkColors: Float32Array, instance: number): number[] {
  return Array.from(chunkColors.slice(instance * 3, instance * 3 + 3));
}

describe("actor decoder", () => {
  it("assigns negative coordinates and exact cell boundaries stably", () => {
    const chunks = decodeActors(actorsFixture([
      { position: [31.999, 0, -0.001] },
      { position: [32, 0, 0] },
      { position: [-32, -32, -32] },
    ]));
    expect(chunks.map((chunk) => chunk.key)).toEqual(["0:0:-1", "1:0:0", "-1:-1:-1"]);
    expect(chunks.map((chunk) => Array.from(chunk.recordIndexes))).toEqual([[0], [1], [2]]);
  });

  it("matches Three.js Matrix4.compose for an instance transform", () => {
    const position = new Vector3(4, -2, 7);
    const quaternion = new Quaternion().setFromAxisAngle(new Vector3(0.25, 1, 0).normalize(), 0.7);
    const scale = new Vector3(2, 3, -4);
    const [chunk] = decodeActors(actorsFixture([{
      position: [position.x, position.y, position.z],
      quaternion: [quaternion.x, quaternion.y, quaternion.z, quaternion.w],
      scale: [scale.x, scale.y, scale.z],
    }]));
    const expected = new Matrix4().compose(position, quaternion, scale).elements;
    chunk.matrices.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 5));
  });

  it("computes bounds from the rotated bottom-pivot placeholder box", () => {
    const quaternion = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2);
    const [chunk] = decodeActors(actorsFixture([{
      position: [10, 0, 0],
      quaternion: [quaternion.x, quaternion.y, quaternion.z, quaternion.w],
      scale: [2, 4, 6],
    }]));
    const expected = [6, -1, -3, 10, 1, 3];
    chunk.bounds.forEach((value, index) => expect(value).toBeCloseTo(expected[index], 5));
  });

  it("uses the paint colour for a paintable item and leaves the rest white", () => {
    const buffer = actorsFixture([
      { itemId: 4, position: [0, 0, 0], flags: UGCA_FLAG_HAS_COLOR, color: [0.25, 0.5, 0.75] },
      { itemId: 122, position: [1, 0, 0], flags: UGCA_FLAG_HAS_COLOR, color: [0.9, 0.1, 0.2] },
    ]);
    const [chunk] = decodeActors(buffer, [4]);
    expect(colorOf(chunk.colors, 0).map((value) => Number(value.toFixed(3)))).toEqual([0.25, 0.5, 0.75]);
    // A fixed item still carries three leading parameters where the colour
    // lives, so its record colour is noise; white lets its material show.
    expect(colorOf(chunk.colors, 1)).toEqual([1, 1, 1]);
  });

  it("trusts a record's own colour when the item table is unavailable", () => {
    const buffer = actorsFixture([
      { itemId: 4, position: [0, 0, 0], flags: UGCA_FLAG_HAS_COLOR, color: [0.25, 0.5, 0.75] },
      { itemId: 122, position: [1, 0, 0], flags: UGCA_FLAG_HAS_COLOR, color: [1, 1, 1] },
    ]);
    const [chunk] = decodeActors(buffer, null);
    expect(colorOf(chunk.colors, 0).map((value) => Number(value.toFixed(3)))).toEqual([0.25, 0.5, 0.75]);
    expect(colorOf(chunk.colors, 1)).toEqual([1, 1, 1]);
  });

  it("ignores a record colour that carries no colour flag", () => {
    const [chunk] = decodeActors(actorsFixture([{ itemId: 4, position: [0, 0, 0], color: [0.9, 0.1, 0.2] }]), [4]);
    expect(colorOf(chunk.colors, 0)).toEqual([1, 1, 1]);
  });

  it("rejects non-finite transforms before allocating a scene", () => {
    const buffer = actorsFixture([{ position: [0, 0, 0] }]);
    new DataView(buffer).setFloat32(UGCA_HEADER_SIZE + 20, Infinity, true);
    expect(() => decodeActors(buffer)).toThrow("non-finite transform");
  });

  it("rejects reserved record flags", () => {
    expect(() => decodeActors(actorsFixture([{ position: [0, 0, 0], flags: 0x02 }]))).toThrow("Unsupported UGCA record flags");
  });
});
