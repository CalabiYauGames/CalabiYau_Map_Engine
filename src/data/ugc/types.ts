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
 * How one placed actor is related to another, by actor ID (`Ord`).
 *
 * Two kinds, and which one applies is a property of the item's Blueprint rather
 * than of the map:
 *
 * - **`pairs`** is `ConnectActorIDMap`, one-to-one and ordered: the first ID is
 *   the actor the player placed and the second is the partner that came with
 *   it. Only 机关门套件 (89 -> 92) and 传送门 (112 -> 113) use it, and neither
 *   partner has a menu entry of its own, so a pair is either whole or wrong.
 * - **`groups`** is `MainChildActorIDMap`, one-to-many: a 计分板 and its 得分区,
 *   a 小兵出生点 and its path. **The child order is the path order** for
 *   140 -> 141, so this is a list rather than a set. Children are ordinary
 *   placeable items, so one with no group is still a legal actor.
 *
 * Both name actors by the `actorId` in the record, never by index -- the game
 * itself writes the pair as 89 -> 92 whichever order the two records happen to
 * appear in the actor array.
 */
export interface ActorGroup {
  main: number;
  children: number[];
}

export interface MapLinks {
  pairs: [number, number][];
  groups: ActorGroup[];
}

/**
 * Where each region of the plaintext payload begins, so a writer can splice
 * actors into a file without re-encoding the parts it did not touch.
 *
 * Everything outside the actor array -- the map name, the multi-hundred-kilobyte
 * Detour blob -- is copied verbatim from the source bytes, which is both faster
 * than rebuilding it and the only way to guarantee an edited map keeps fields
 * this parser deliberately walks past.
 */
export interface PayloadSections {
  /** End of `FString mapName` + `uint8 mapSize`, i.e. the `actorCount` field. */
  prefixEnd: number;
  /** First byte of the first actor record. */
  actorsStart: number;
  /** One past the last actor record: `skyLevelNameIndex`. */
  actorsEnd: number;
  /**
   * First byte of the relationship maps, i.e. one past `groundNameIndex`.
   *
   * Equal to `linksEnd` for a file too old to carry either map, which is why
   * the writer keys off the file version rather than off this being non-empty.
   */
  linksStart: number;
  /** One past the relationship maps: the version 7 navigation blob. */
  linksEnd: number;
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
  /**
   * The two relationship maps, decoded.
   *
   * Retained rather than skipped because the editor can now create them: a
   * 传送门 is two actors plus one pair, and an entry pointing at an actor the
   * user has since deleted is a dangling handle the game follows.
   */
  links: MapLinks;
  navmesh: UgcNavMesh | null;
  /** The authenticated payload itself, retained for byte-exact re-serialization. */
  plaintext: Uint8Array;
  sections: PayloadSections;
}
