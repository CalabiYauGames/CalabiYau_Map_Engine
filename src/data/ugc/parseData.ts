/**
 * Decrypt and parse a CalabiYau UGC `.data` file entirely in the browser.
 *
 * This is a faithful TypeScript port of the confirmed read path in
 * `tools/ugc_map.py`: the SHA-1/MD5/AES-256-ECB envelope, the common payload
 * prefix, version-gated actor records and relationship maps, and the version 7
 * WCGU/Detour navigation blob.  Only the sections the scene compiler consumes
 * are retained from each Detour tile; the remaining sections are walked for
 * their sizes so downstream offsets stay correct.
 */

import { aes256EcbDecrypt, expandKey } from "./aesEcb";
import { md5, toHex } from "./md5";
import { bytesEqual, sha1Bytes } from "./hashes";
import { BinaryReader, UgcMapError } from "./reader";
import type { ActorGroup, ActorRecord, ActorTransform, MapLinks, NavTile, UgcMap, UgcNavMesh } from "./types";
import type { Vector3 } from "./coords";

const FILE_HEADER_SIZE = 1 + 4 + 20;
const AES_BLOCK_SIZE = 16;
const LATEST_KNOWN_FILE_VERSION = 7;
const MIN_SUPPORTED_FILE_VERSION = 3;
const UGC_NAVMESH_MAGIC = 0x55474357; // "WCGU"
const DETOUR_NAVMESH_MAGIC = 0x444e4156; // "VAND"
const DETOUR_NAVMESH_VERSION = 7;
const DETOUR_MESH_HEADER_SIZE = 116;
const DETOUR_MAX_VERTICES_PER_POLYGON = 6;
const DETOUR_POLY_SIZE = 32;
const DETOUR_LINK_SIZE = 16;
const DETOUR_DETAIL_MESH_SIZE = 12;
const DETOUR_BV_NODE_SIZE = 16;
const DETOUR_OFF_MESH_CONNECTION_SIZE = 40;
const DETOUR_OFF_MESH_SEGMENT_CONNECTION_SIZE = 64;
const DETOUR_CLUSTER_SIZE = 20;

const COMPACT_ROTATIONS: Vector3[] = [
  [0, 0, 0],
  [0, 90, 0],
  [0, 180, 0],
  [0, 270, 0],
];

export interface ParseLimits {
  maxActors: number;
  maxParamsPerActor: number;
  maxContainerEntries: number;
  maxContainerValuesPerEntry: number;
  maxNavmeshSize: number;
  maxNavmeshTiles: number;
}

export const DEFAULT_LIMITS: ParseLimits = {
  maxActors: 1_000_000,
  maxParamsPerActor: 1_000_000,
  maxContainerEntries: 1_000_000,
  maxContainerValuesPerEntry: 1_000_000,
  maxNavmeshSize: 512 * 1024 * 1024,
  maxNavmeshTiles: 1_000_000,
};

// Version 3 has no custom-data field after the fixed actor metadata.
const MIN_ACTOR_SIZE = 1 + 7 + 2 + 4 + 8;

function align4(size: number): number {
  return (size + 3) & ~3;
}

interface DecryptedFile {
  gameMode: number;
  fileVersion: number;
  storedSha1: Uint8Array;
  plaintext: Uint8Array;
}

/** Parse, decrypt, and authenticate a complete UGC file buffer. */
export async function decryptUgcFile(data: Uint8Array): Promise<DecryptedFile> {
  if (data.length < 5) throw new UgcMapError(`UGC file is too small for its prefix: ${data.length} bytes`);
  const reader = new BinaryReader(data, "UGC file");
  const gameMode = reader.readU8("game mode");
  const fileVersion = reader.readI32("file version");
  if (fileVersion < MIN_SUPPORTED_FILE_VERSION) {
    throw new UgcMapError(
      `UGC file version ${fileVersion} uses a legacy payload layout; this parser supports versions ` +
        `${MIN_SUPPORTED_FILE_VERSION} through ${LATEST_KNOWN_FILE_VERSION}`,
    );
  }
  if (fileVersion > LATEST_KNOWN_FILE_VERSION) {
    throw new UgcMapError(`unsupported UGC file version ${fileVersion}; latest known version is ${LATEST_KNOWN_FILE_VERSION}`);
  }
  if (data.length < FILE_HEADER_SIZE + AES_BLOCK_SIZE) {
    throw new UgcMapError(`UGC file is too small: ${data.length} bytes; need at least ${FILE_HEADER_SIZE + AES_BLOCK_SIZE}`);
  }
  const storedSha1 = reader.readBytes(20, "plaintext SHA-1").slice();
  const ciphertext = reader.readRemaining("ciphertext");
  if (ciphertext.length % AES_BLOCK_SIZE) throw new UgcMapError(`ciphertext size ${ciphertext.length} is not AES-block aligned`);

  const keyBytes = new TextEncoder().encode(toHex(md5(storedSha1))); // 32 ASCII bytes
  const plaintext = aes256EcbDecrypt(expandKey(keyBytes), ciphertext);
  const actualSha1 = await sha1Bytes(plaintext);
  if (!bytesEqual(actualSha1, storedSha1)) {
    throw new UgcMapError(`decrypted plaintext SHA-1 mismatch: stored=${toHex(storedSha1)} actual=${toHex(actualSha1)}`);
  }
  return { gameMode, fileVersion, storedSha1, plaintext };
}

function readActorTransform(reader: BinaryReader, actorIndex: number): ActorTransform {
  const modeOffset = reader.offset;
  const mode = reader.readU8("actor transform mode");
  if (mode === 1) {
    const c = reader.readBytes(7, "actor compact data");
    const [a, b, cc, d, e, f, rotationIndex] = c;
    if (rotationIndex >= COMPACT_ROTATIONS.length) {
      throw new UgcMapError(`invalid compact rotation index ${rotationIndex} for actor[${actorIndex}] at 0x${modeOffset.toString(16)} in ${reader.name}`);
    }
    return {
      mode,
      location: [d * 100 + a * 25600 + 50, e * 100 + b * 25600 + 50, f * 100 + cc * 25600],
      scale: [1, 1, 1],
      rotation: COMPACT_ROTATIONS[rotationIndex],
    };
  }
  if (mode === 2) {
    return {
      mode,
      location: reader.readVec3("actor location"),
      scale: reader.readVec3("actor scale"),
      rotation: reader.readVec3("actor rotation"),
    };
  }
  if (mode === 3) {
    const location = reader.readVec3("actor location");
    const scaleBytes = reader.readBytes(3, "actor scale bytes");
    return {
      mode,
      location,
      scale: [scaleBytes[0], scaleBytes[1], scaleBytes[2]],
      rotation: [0, 0, 0],
    };
  }
  throw new UgcMapError(`unknown transform mode ${mode} for actor[${actorIndex}] at 0x${modeOffset.toString(16)} in ${reader.name}`);
}

function readActor(reader: BinaryReader, actorIndex: number, fileVersion: number, maxParams: number): ActorRecord {
  const transform = readActorTransform(reader, actorIndex);
  const itemId = reader.readU16("actor item ID");
  const actorId = reader.readI32("actor actor ID");
  const unknownValue = reader.readU64("actor unknown value");
  let params: number[] = [];
  if (fileVersion === 3) {
    params = [];
  } else if (fileVersion <= 5) {
    params = reader.readVec3("actor legacy custom data");
  } else {
    const count = reader.readCount("actor parameter count", maxParams, 4);
    params = new Array(count);
    for (let i = 0; i < count; i += 1) params[i] = reader.readF32("actor parameter");
  }
  return { transform, itemId, actorId, unknownValue, params };
}

/** `ConnectActorIDMap`: `TMap<int32, int32>`, one entry per connected pair. */
function readIntMap(reader: BinaryReader, maxEntries: number): [number, number][] {
  const count = reader.readCount("connect actor ID map count", maxEntries, 8);
  const pairs: [number, number][] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    pairs[i] = [reader.readI32(`connect actor ID map[${i}] key`), reader.readI32(`connect actor ID map[${i}] value`)];
  }
  return pairs;
}

/** `MainChildActorIDMap`: `TMap<int32, TArray<int32>>`; the child order matters. */
function readIntArrayMap(reader: BinaryReader, maxEntries: number, maxValues: number): ActorGroup[] {
  const count = reader.readCount("main-child actor ID map count", maxEntries, 8);
  const groups: ActorGroup[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const main = reader.readI32(`main-child actor ID map[${i}] key`);
    const valueCount = reader.readCount(`main-child actor ID map[${i}] child count`, maxValues, 4);
    const children: number[] = new Array(valueCount);
    for (let child = 0; child < valueCount; child += 1) {
      children[child] = reader.readI32(`main-child actor ID map[${i}] child[${child}]`);
    }
    groups[i] = { main, children };
  }
  return groups;
}

function readDetourTile(tileData: Uint8Array, tileIndex: number): NavTile {
  const tile = new BinaryReader(tileData, `Detour tile[${tileIndex}]`);
  const magic = tile.readU32("Detour magic");
  if (magic !== DETOUR_NAVMESH_MAGIC) {
    throw new UgcMapError(`unexpected tile[${tileIndex}] Detour magic 0x${magic.toString(16)}; expected 0x${DETOUR_NAVMESH_MAGIC.toString(16)}`);
  }
  const version = tile.readU32("Detour version");
  if (version !== DETOUR_NAVMESH_VERSION) {
    throw new UgcMapError(`unexpected tile[${tileIndex}] Detour version ${version}; expected ${DETOUR_NAVMESH_VERSION}`);
  }
  tile.readI32("x");
  tile.readI32("y");
  tile.readI32("layer");
  tile.readU32("user ID");
  const polygonCount = tile.readI32("polygon count");
  const vertexCount = tile.readI32("vertex count");
  const maxLinkCount = tile.readI32("max link count");
  const detailMeshCount = tile.readI32("detail mesh count");
  const detailVertexCount = tile.readI32("detail vertex count");
  const detailTriangleCount = tile.readI32("detail triangle count");
  const bvNodeCount = tile.readI32("BV node count");
  const offMeshConnectionCount = tile.readI32("off-mesh connection count");
  const offMeshSegmentConnectionCount = tile.readI32("off-mesh segment connection count");
  const offMeshBase = tile.readI32("off-mesh base");
  tile.readI32("off-mesh segment polygon base");
  tile.readI32("off-mesh segment vertex base");
  // walkable height/radius/climb, bounds min/max, quant factor, cluster count.
  tile.skip(3 * 4, "walkability");
  tile.skip(6 * 4, "bounds");
  tile.readF32("BV quantization factor");
  const clusterCount = tile.readI32("cluster count");
  if (tile.offset !== DETOUR_MESH_HEADER_SIZE) throw new UgcMapError("Detour mesh header layout is not 116 bytes");

  // Cheap structural check so a corrupt header fails before large allocations.
  const counts: Array<[number, number]> = [
    [vertexCount, 12],
    [polygonCount, DETOUR_POLY_SIZE],
    [maxLinkCount, DETOUR_LINK_SIZE],
    [detailMeshCount, DETOUR_DETAIL_MESH_SIZE],
    [detailVertexCount, 12],
    [detailTriangleCount, 4],
    [bvNodeCount, DETOUR_BV_NODE_SIZE],
    [offMeshConnectionCount, DETOUR_OFF_MESH_CONNECTION_SIZE],
    [offMeshSegmentConnectionCount, DETOUR_OFF_MESH_SEGMENT_CONNECTION_SIZE],
    [clusterCount, DETOUR_CLUSTER_SIZE],
  ];
  let expected = DETOUR_MESH_HEADER_SIZE;
  for (const [count, stride] of counts) {
    if (count < 0 || count > Math.floor(tileData.length / stride)) {
      throw new UgcMapError(`impossible tile[${tileIndex}] section count ${count} for ${tileData.length}-byte tile`);
    }
    expected += count * stride;
  }
  expected += align4(offMeshBase * 2);
  if (expected !== tileData.length) {
    throw new UgcMapError(`tile[${tileIndex}] section sizes consume ${expected} bytes, but the tile contains ${tileData.length}`);
  }
  if (polygonCount <= 0 || vertexCount <= 0 || offMeshBase <= 0 || offMeshBase > polygonCount) {
    throw new UgcMapError(`tile[${tileIndex}] has an invalid polygon/vertex/off-mesh layout`);
  }

  // Vertices.
  const vertices = new Float32Array(vertexCount * 3);
  for (let i = 0; i < vertices.length; i += 1) vertices[i] = tile.readF32("vertex");

  // Polygons: keep only vertex count and indices; skip neighbours/flags.
  const polygonVertexCounts = new Uint8Array(polygonCount);
  const polygonVertexIndices = new Uint16Array(polygonCount * DETOUR_MAX_VERTICES_PER_POLYGON);
  for (let p = 0; p < polygonCount; p += 1) {
    tile.readU32("polygon saved first link");
    for (let v = 0; v < DETOUR_MAX_VERTICES_PER_POLYGON; v += 1) {
      polygonVertexIndices[p * DETOUR_MAX_VERTICES_PER_POLYGON + v] = tile.readU16("polygon vertex");
    }
    tile.skip(DETOUR_MAX_VERTICES_PER_POLYGON * 2, "polygon neighbours");
    tile.readU16("polygon flags");
    polygonVertexCounts[p] = tile.readU8("polygon vertex count");
    tile.readU8("polygon area and type");
  }

  // Saved runtime links: skipped.
  tile.skip(maxLinkCount * DETOUR_LINK_SIZE, "saved runtime links");

  // Detail meshes.
  const detailVertexBase = new Uint32Array(detailMeshCount);
  const detailTriangleBase = new Uint32Array(detailMeshCount);
  const detailTriangleCountArr = new Uint32Array(detailMeshCount);
  for (let d = 0; d < detailMeshCount; d += 1) {
    detailVertexBase[d] = tile.readU32("detail mesh vertex base");
    detailTriangleBase[d] = tile.readU32("detail mesh triangle base");
    tile.readU8("detail mesh vertex count");
    detailTriangleCountArr[d] = tile.readU8("detail mesh triangle count");
    tile.skip(2, "detail mesh padding");
  }

  // Detail vertices and triangles.
  const detailVertices = new Float32Array(detailVertexCount * 3);
  for (let i = 0; i < detailVertices.length; i += 1) detailVertices[i] = tile.readF32("detail vertex");
  const detailTriangles = tile.readBytes(detailTriangleCount * 4, "detail triangles").slice();

  return {
    offMeshBase,
    vertices,
    detailVertices,
    detailTriangles,
    polygonVertexCounts,
    polygonVertexIndices,
    detailVertexBase,
    detailTriangleBase,
    detailTriangleCount: detailTriangleCountArr,
  };
}

function readNavmeshBlob(reader: BinaryReader, maxSize: number, maxTiles: number): UgcNavMesh | null {
  const serializedSize = reader.readCount("version 7 navmesh byte-array size", maxSize);
  const raw = reader.readBytes(serializedSize, "version 7 navmesh byte array");
  if (raw.length === 0) return { tiles: [] };
  const nav = new BinaryReader(raw, "version 7 navmesh");
  const magic = nav.readU32("magic");
  if (magic !== UGC_NAVMESH_MAGIC) {
    throw new UgcMapError(`unexpected version 7 navmesh magic 0x${magic.toString(16)}; expected 0x${UGC_NAVMESH_MAGIC.toString(16)}`);
  }
  // dtNavMeshParams: origin[3], tileWidth, tileHeight, maxTiles, maxPolys.
  nav.skip(3 * 4 + 2 * 4 + 2 * 4, "params");
  const tileCount = nav.readCount("tile count", maxTiles, 4);
  const tiles: NavTile[] = [];
  for (let i = 0; i < tileCount; i += 1) {
    const tileSize = nav.readCount(`tile[${i}] size`, nav.remaining);
    const tileData = nav.readBytes(tileSize, `tile[${i}] data`);
    if (tileSize < DETOUR_MESH_HEADER_SIZE) throw new UgcMapError(`tile[${i}] is too small for a Detour mesh header: ${tileSize} bytes`);
    tiles.push(readDetourTile(tileData, i));
  }
  if (nav.remaining) throw new UgcMapError(`version 7 navmesh has ${nav.remaining} unexpected bytes after ${tileCount} tiles`);
  return { tiles };
}

/** Parse the authenticated payload into the viewer's semantic model. */
export function parsePayload(
  file: DecryptedFile,
  limits: ParseLimits = DEFAULT_LIMITS,
): UgcMap {
  const reader = new BinaryReader(file.plaintext, "UGC plaintext");
  const mapName = reader.readFString("map name");
  const mapSize = reader.readU8("map size");
  const prefixEnd = reader.offset;
  const actorCount = reader.readCount("actor count", limits.maxActors, MIN_ACTOR_SIZE);
  const actorsStart = reader.offset;
  const actors: ActorRecord[] = new Array(actorCount);
  // One extra slot, filled with `actorsEnd`, so `[i]..[i + 1]` is actor `i`'s
  // own bytes for every actor including the last.
  const actorOffsets = new Uint32Array(actorCount + 1);
  for (let i = 0; i < actorCount; i += 1) {
    actorOffsets[i] = reader.offset;
    actors[i] = readActor(reader, i, file.fileVersion, limits.maxParamsPerActor);
  }
  const actorsEnd = reader.offset;
  actorOffsets[actorCount] = actorsEnd;

  const skyLevelNameIndex = reader.readI32("sky level name index");
  const groundNameIndex = reader.readI32("ground name index");
  const linksStart = reader.offset;
  const links: MapLinks = { pairs: [], groups: [] };
  if (file.fileVersion >= 5) links.pairs = readIntMap(reader, limits.maxContainerEntries);
  if (file.fileVersion >= 6) links.groups = readIntArrayMap(reader, limits.maxContainerEntries, limits.maxContainerValuesPerEntry);
  const linksEnd = reader.offset;
  let navmesh: UgcNavMesh | null = null;
  if (file.fileVersion >= 7) navmesh = readNavmeshBlob(reader, limits.maxNavmeshSize, limits.maxNavmeshTiles);
  const logicalEnd = reader.offset;

  const padding = reader.readRemaining("AES padding");
  if (padding.length > AES_BLOCK_SIZE - 1) throw new UgcMapError(`unexpected ${padding.length} bytes after the version ${file.fileVersion} logical payload`);
  for (const byte of padding) if (byte !== 0) throw new UgcMapError("nonzero data found in AES padding");

  return {
    header: { gameMode: file.gameMode, fileVersion: file.fileVersion, storedSha1: file.storedSha1 },
    plaintextSize: file.plaintext.length,
    mapName,
    mapSize,
    skyLevelNameIndex,
    groundNameIndex,
    actors,
    actorOffsets,
    links,
    navmesh,
    plaintext: file.plaintext,
    sections: { prefixEnd, actorsStart, actorsEnd, linksStart, linksEnd, logicalEnd },
  };
}
