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

export interface UgcMap {
  header: UgcHeader;
  plaintextSize: number;
  mapName: string;
  mapSize: number;
  actors: ActorRecord[];
  navmesh: UgcNavMesh | null;
}
