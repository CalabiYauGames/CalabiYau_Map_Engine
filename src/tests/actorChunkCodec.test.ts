// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  ACTOR_CHUNK_BINARY_VERSION,
  ACTOR_CHUNK_HEADER_BYTES,
  ACTOR_CHUNK_MAGIC,
  ActorChunkCodecError,
  decodeActorChunk,
  encodeActorChunk,
  type ActorChunkCodecLimits,
} from "../project/actorChunkCodec";
import type { ActorRecord } from "../project/model";

const LIMITS: ActorChunkCodecLimits = {
  maxActors: 100,
  maxBytes: 1_000_000,
  maxParamsPerActor: 8,
};

function fixtureActors(): ActorRecord[] {
  return [
    {
      id: "actor-grid",
      nativeId: 9_007_199_254_740_000,
      itemId: 65_535,
      actorId: 123_456_789,
      transform: { mode: 1, cell: [-12, 0, 99.5], rotationIndex: 255 },
      color: [-2, Math.fround(0.1234567), 100],
      params: [0, 0, Math.PI],
      capabilities: { translate: true, rotateAxes: [false, true, false], scale: false },
    },
    {
      id: "演员-é",
      itemId: 7,
      actorId: 0,
      transform: {
        mode: 2,
        location: [1.25, -2.5, 3.75],
        scale: [1, 2, 3],
        rotation: [-180, 90, 0],
      },
      color: null,
      params: [],
      capabilities: { translate: false, rotateAxes: [true, true, true], scale: true },
    },
    {
      id: "actor-volume",
      itemId: 63,
      actorId: 42,
      transform: { mode: 3, location: [100, 200, 300], scale: [2, 4, 8] },
      color: [1, 1, 1],
      params: [Number.MIN_VALUE, Number.MAX_VALUE],
      capabilities: { translate: true, rotateAxes: [false, false, false], scale: true },
    },
  ];
}

function expectCodecError(action: () => unknown, kind: ActorChunkCodecError["kind"]): void {
  try {
    action();
    throw new Error("expected Actor chunk codec failure");
  } catch (error) {
    expect(error).toBeInstanceOf(ActorChunkCodecError);
    expect((error as ActorChunkCodecError).kind).toBe(kind);
  }
}

function copy(bytes: Uint8Array): Uint8Array {
  return Uint8Array.from(bytes);
}

describe("deterministic binary Actor chunk codec", () => {
  it("writes a versioned binary header and round-trips every Actor field deterministically", () => {
    const actors = fixtureActors();
    const first = encodeActorChunk(17, actors, LIMITS);
    const second = encodeActorChunk(17, structuredClone(actors), LIMITS);
    expect(first).toEqual(second);
    expect([...first.subarray(0, ACTOR_CHUNK_MAGIC.byteLength)]).toEqual([...ACTOR_CHUNK_MAGIC]);

    const header = new DataView(first.buffer, first.byteOffset, ACTOR_CHUNK_HEADER_BYTES);
    expect(header.getUint16(8, true)).toBe(ACTOR_CHUNK_BINARY_VERSION);
    expect(header.getUint16(10, true)).toBe(0);
    expect(header.getUint32(12, true)).toBe(17);
    expect(header.getUint32(16, true)).toBe(actors.length);

    const decoded = decodeActorChunk(first, 17, LIMITS);
    expect(decoded).toEqual({ version: 2, chunkIndex: 17, actors });
    // The wire canonicalizes negative zero just like canonical project JSON did.
    expect(Object.is(decoded.actors[0].params[1], -0)).toBe(false);
  });

  it("rejects legacy JSON, bad magic/version/index, reserved flags and trailing bytes", () => {
    const encoded = encodeActorChunk(3, [fixtureActors()[0]], LIMITS);
    expectCodecError(() => decodeActorChunk(new TextEncoder().encode('{"schemaVersion":1}'), 3, LIMITS), "malformed");

    const badMagic = copy(encoded);
    badMagic[0] ^= 0xff;
    expectCodecError(() => decodeActorChunk(badMagic, 3, LIMITS), "malformed");

    const badVersion = copy(encoded);
    new DataView(badVersion.buffer).setUint16(8, 1, true);
    expectCodecError(() => decodeActorChunk(badVersion, 3, LIMITS), "malformed");
    expectCodecError(() => decodeActorChunk(encoded, 4, LIMITS), "malformed");

    const headerFlags = copy(encoded);
    new DataView(headerFlags.buffer).setUint16(10, 1, true);
    expectCodecError(() => decodeActorChunk(headerFlags, 3, LIMITS), "malformed");

    const idBytes = new TextEncoder().encode(fixtureActors()[0].id).byteLength;
    const actorFlags = copy(encoded);
    actorFlags[ACTOR_CHUNK_HEADER_BYTES + 2 + idBytes] = 0x80;
    expectCodecError(() => decodeActorChunk(actorFlags, 3, LIMITS), "malformed");

    const capabilityFlags = copy(encoded);
    capabilityFlags[capabilityFlags.byteLength - 1] = 0x80;
    expectCodecError(() => decodeActorChunk(capabilityFlags, 3, LIMITS), "malformed");

    const trailing = new Uint8Array(encoded.byteLength + 1);
    trailing.set(encoded);
    expectCodecError(() => decodeActorChunk(trailing, 3, LIMITS), "malformed");
  });

  it("rejects truncation, impossible lengths, invalid UTF-8 and non-finite wire values", () => {
    const actor = fixtureActors()[0];
    const encoded = encodeActorChunk(0, [actor], LIMITS);
    for (const length of [0, ACTOR_CHUNK_HEADER_BYTES - 1, encoded.byteLength - 1]) {
      expectCodecError(() => decodeActorChunk(encoded.subarray(0, length), 0, LIMITS), "malformed");
    }

    const impossibleIdLength = copy(encoded);
    new DataView(impossibleIdLength.buffer).setUint16(ACTOR_CHUNK_HEADER_BYTES, 0xffff, true);
    expectCodecError(() => decodeActorChunk(impossibleIdLength, 0, LIMITS), "quota");

    const invalidUtf8 = copy(encoded);
    invalidUtf8[ACTOR_CHUNK_HEADER_BYTES + 2] = 0xff;
    expectCodecError(() => decodeActorChunk(invalidUtf8, 0, LIMITS), "malformed");

    const impossibleActorCount = copy(encoded);
    new DataView(impossibleActorCount.buffer).setUint32(16, LIMITS.maxActors, true);
    expectCodecError(() => decodeActorChunk(impossibleActorCount, 0, LIMITS), "malformed");

    const modeOffset = ACTOR_CHUNK_HEADER_BYTES + 2 + new TextEncoder().encode(actor.id).byteLength + 1 + 8 + 8 + 8;
    const nonFinite = copy(encoded);
    new DataView(nonFinite.buffer).setFloat64(modeOffset + 1, Number.NaN, true);
    expectCodecError(() => decodeActorChunk(nonFinite, 0, LIMITS), "malformed");
  });

  it("enforces Actor, byte, ID and per-Actor param quotas before allocation", () => {
    const actors = fixtureActors();
    const encoded = encodeActorChunk(0, actors, LIMITS);
    expectCodecError(() => decodeActorChunk(encoded, 0, { ...LIMITS, maxActors: 2 }), "quota");
    expectCodecError(() => decodeActorChunk(encoded, 0, { ...LIMITS, maxBytes: encoded.byteLength - 1 }), "quota");
    expectCodecError(() => encodeActorChunk(0, actors, { ...LIMITS, maxBytes: ACTOR_CHUNK_HEADER_BYTES }), "quota");
    expectCodecError(() => encodeActorChunk(0, actors, { ...LIMITS, maxActors: 2 }), "quota");
    expectCodecError(() => encodeActorChunk(0, actors, { ...LIMITS, maxIdUtf8Bytes: 4 }), "quota");
    expectCodecError(() => encodeActorChunk(0, actors, { ...LIMITS, maxParamsPerActor: 2 }), "quota");

    const paramCountOffset = (() => {
      const idBytes = new TextEncoder().encode(actors[0].id).byteLength;
      // header + id prefix/content + flags/nativeId/itemId/actorId + mode/cell/rotation + color flags/RGB
      return ACTOR_CHUNK_HEADER_BYTES + 2 + idBytes + 1 + 8 + 8 + 8 + 1 + 24 + 8 + 1 + 12;
    })();
    const oversizedParamCount = copy(encodeActorChunk(0, [actors[0]], LIMITS));
    new DataView(oversizedParamCount.buffer).setUint32(paramCountOffset, 9, true);
    expectCodecError(() => decodeActorChunk(oversizedParamCount, 0, LIMITS), "quota");
  });

  it("rejects non-canonical IDs and invalid values during encoding", () => {
    const actor = fixtureActors()[0];
    expectCodecError(() => encodeActorChunk(0, [{ ...actor, id: "e\u0301" }], LIMITS), "malformed");
    expectCodecError(() => encodeActorChunk(0, [{ ...actor, itemId: -1 }], LIMITS), "malformed");
    for (const value of [Infinity, NaN, 3.5e38]) {
      expectCodecError(() => encodeActorChunk(0, [{ ...actor, color: [0, value, 1] }], LIMITS), "malformed");
    }
    expectCodecError(() => encodeActorChunk(0, [{ ...actor, params: [Number.POSITIVE_INFINITY] }], LIMITS), "malformed");
  });
});
