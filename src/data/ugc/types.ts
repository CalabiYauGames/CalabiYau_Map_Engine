import type { Vector3 } from "./coords";

/** Semantic model of a parsed UGC map -- only the fields the viewer compiles. */

export interface UgcHeader {
  gameMode: number;
  fileVersion: number;
  storedSha1: Uint8Array;
}

export interface ActorTransform {
  mode: number;
  location: Vector3;
  scale: Vector3;
  rotation: Vector3;
}

export interface ActorRecord {
  transform: ActorTransform;
  itemId: number;
  actorId: number;
  /**
   * The eight bytes between `actorId` and the custom data, whose meaning is not
   * recovered.
   *
   * Retained rather than skipped because an editor re-serializes the records it
   * touches: a field nobody has decoded is exactly the one that must survive a
   * round trip untouched.
   */
  unknownValue: bigint;
  params: number[];
}

export interface NavTile {
  offMeshBase: number;
  vertices: Float32Array; // vertexCount * 3
  detailVertices: Float32Array; // detailVertexCount * 3
  detailTriangles: Uint8Array; // detailTriangleCount * 4
  polygonVertexCounts: Uint8Array; // per polygon (ground polygons only needed)
  polygonVertexIndices: Uint16Array; // per polygon: 6 slots (padded), stride 6
  detailVertexBase: Uint32Array; // per detail mesh
  detailTriangleBase: Uint32Array; // per detail mesh
  detailTriangleCount: Uint32Array; // per detail mesh
}

export interface UgcNavMesh {
  tiles: NavTile[];
}

/**
 * Where each region of the plaintext payload begins, so a writer can splice
 * actors into a file without re-encoding the parts it did not touch.
 *
 * Everything outside the actor array -- the map name, the relationship maps,
 * the multi-hundred-kilobyte Detour blob -- is copied verbatim from the source
 * bytes, which is both faster than rebuilding it and the only way to guarantee
 * an edited map keeps fields this parser deliberately walks past.
 */
export interface PayloadSections {
  /** End of `FString mapName` + `uint8 mapSize`, i.e. the `actorCount` field. */
  prefixEnd: number;
  /** First byte of the first actor record. */
  actorsStart: number;
  /** One past the last actor record: `skyLevelNameIndex`. */
  actorsEnd: number;
  /** One past the logical payload, before the zero padding to the AES block. */
  logicalEnd: number;
}

export interface UgcMap {
  header: UgcHeader;
  plaintextSize: number;
  mapName: string;
  mapSize: number;
  /**
   * The two level presets the create dialog picks: `UGCMap_SkyRender_N` and the
   * ground material. Retained rather than skipped because they are settings a
   * user edits, and an editor that rewrites them has to show what they are now.
   */
  skyLevelNameIndex: number;
  groundNameIndex: number;
  actors: ActorRecord[];
  /**
   * Where every actor record starts, plus a final entry at `actorsEnd`.
   *
   * Records are variable length -- three transform modes, and a parameter array
   * whose size is per actor -- so an editor that rewrites a handful of them can
   * only copy the rest verbatim if it knows where each one begins. Length
   * `actors.length + 1`, so `[i]..[i + 1]` is always actor `i`'s own bytes.
   */
  actorOffsets: Uint32Array;
  navmesh: UgcNavMesh | null;
  /** The authenticated payload itself, retained for byte-exact re-serialization. */
  plaintext: Uint8Array;
  sections: PayloadSections;
}
