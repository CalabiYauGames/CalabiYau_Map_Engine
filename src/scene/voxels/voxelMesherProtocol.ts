// 中文：体素网格化 Worker 的请求/响应协议与版本关联校验。
import {
  emitGreedyGeometry,
  greedyMesh,
  type VoxelChunkSnapshot,
  type VoxelDescriptor,
} from "./greedyMesher";

/** Revision order: -X, +X, -Y, +Y, -Z, +Z. */
export type HaloRevisionVector = readonly [number, number, number, number, number, number];

/** Fields that make a mesh result valid for one exact chunk boundary state. */
// 中文：请求与结果共有的关联字段（会话、块 key、块与 halo 版本）。
export interface VoxelMeshCorrelation {
  readonly session: number;
  readonly requestId: number;
  readonly chunkKey: string;
  readonly chunkRevision: number;
  readonly haloRevisions: HaloRevisionVector;
}

export interface VoxelMeshRequest extends VoxelMeshCorrelation {
  readonly type: "mesh";
  readonly snapshot: VoxelMeshSnapshot;
}

/** Compact, transferable snapshot. Descriptor ids in `halo` are local to this job. */
// 中文：可转移的快照；halo 中的描述子 id 为作业内局部值。
export interface VoxelMeshSnapshot {
  readonly size: readonly [number, number, number];
  readonly halo: Uint16Array;
  readonly descriptorOcclusion: Uint8Array;
  /** Six global merge keys per local descriptor, in face order. */
  readonly descriptorFaces: Uint32Array;
}

export interface VoxelMeshGeometry {
  readonly mergeKey: number;
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly indices: Uint16Array;
}

export interface VoxelMeshSuccess extends VoxelMeshCorrelation {
  readonly type: "meshed";
  readonly quadCount: number;
  readonly geometries: readonly VoxelMeshGeometry[];
}

export interface VoxelMeshFailure extends VoxelMeshCorrelation {
  readonly type: "error";
  readonly message: string;
}

export type VoxelMeshResponse = VoxelMeshSuccess | VoxelMeshFailure;

export function hasVoxelMeshCorrelation(value: unknown): value is VoxelMeshCorrelation {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<VoxelMeshCorrelation>;
  return Number.isSafeInteger(candidate.session)
    && Number.isSafeInteger(candidate.requestId)
    && typeof candidate.chunkKey === "string"
    && Number.isSafeInteger(candidate.chunkRevision)
    && Array.isArray(candidate.haloRevisions)
    && candidate.haloRevisions.length === 6
    && candidate.haloRevisions.every(Number.isSafeInteger);
}

export function sameVoxelMeshCorrelation(
  left: VoxelMeshCorrelation,
  right: VoxelMeshCorrelation,
): boolean {
  return left.session === right.session
    && left.requestId === right.requestId
    && left.chunkKey === right.chunkKey
    && left.chunkRevision === right.chunkRevision
    && left.haloRevisions.every((revision, index) => revision === right.haloRevisions[index]);
}

/** Pure result gate used before a worker reply may mutate scene state. */
// 中文：纯函数门控：Worker 回复必须与最新请求完全匹配才允许入场景。
export function isCurrentVoxelMeshResponse(
  response: VoxelMeshResponse,
  currentSession: number,
  latestRequest: VoxelMeshCorrelation | undefined,
): boolean {
  return response.session === currentSession
    && latestRequest !== undefined
    && sameVoxelMeshCorrelation(response, latestRequest);
}

function hasTypedArrayTag<T extends ArrayBufferView>(value: unknown, tag: string): value is T {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === tag;
}

function isTransferableArrayBuffer(value: ArrayBufferLike): value is ArrayBuffer {
  return Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

function unpackVoxelMeshSnapshot(snapshot: VoxelMeshSnapshot): VoxelChunkSnapshot {
  const size = snapshot?.size;
  if (!Array.isArray(size)
    || size.length !== 3
    || size.some((value) => !Number.isInteger(value) || value <= 0 || value > 16)) {
    throw new TypeError("Invalid packed voxel chunk size");
  }
  if (!hasTypedArrayTag<Uint16Array>(snapshot.halo, "[object Uint16Array]")
    || !hasTypedArrayTag<Uint8Array>(snapshot.descriptorOcclusion, "[object Uint8Array]")
    || !hasTypedArrayTag<Uint32Array>(snapshot.descriptorFaces, "[object Uint32Array]")) {
    throw new TypeError("Packed voxel snapshot must use typed arrays");
  }
  const expectedHaloLength = (size[0] + 2) * (size[1] + 2) * (size[2] + 2);
  if (snapshot.halo.length !== expectedHaloLength) {
    throw new Error(`Voxel halo has ${snapshot.halo.length} cells; expected ${expectedHaloLength}`);
  }
  const descriptorCount = snapshot.descriptorOcclusion.length;
  if (descriptorCount === 0 || snapshot.descriptorFaces.length !== descriptorCount * 6) {
    throw new Error("Packed voxel descriptor arrays have inconsistent lengths");
  }
  if (snapshot.halo.some((descriptorId) => descriptorId >= descriptorCount)) {
    throw new Error("Voxel halo references a missing local descriptor");
  }

  const descriptors = new Array<VoxelDescriptor>(descriptorCount);
  for (let descriptorId = 0; descriptorId < descriptorCount; descriptorId += 1) {
    const offset = descriptorId * 6;
    descriptors[descriptorId] = {
      occludes: snapshot.descriptorOcclusion[descriptorId] !== 0,
      faces: [
        snapshot.descriptorFaces[offset],
        snapshot.descriptorFaces[offset + 1],
        snapshot.descriptorFaces[offset + 2],
        snapshot.descriptorFaces[offset + 3],
        snapshot.descriptorFaces[offset + 4],
        snapshot.descriptorFaces[offset + 5],
      ],
    };
  }
  return {
    size: [size[0], size[1], size[2]],
    // The mesher only indexes this view. Keeping Uint16 avoids a redundant Worker-side copy.
    halo: snapshot.halo as unknown as Uint32Array,
    descriptors,
  };
}

/** Buffers are job-owned and may be detached immediately after postMessage. */
// 中文：收集快照中可转移的 ArrayBuffer，以便零拷贝 postMessage。
export function voxelMeshRequestTransferList(
  request: Pick<VoxelMeshRequest, "snapshot">,
): ArrayBuffer[] {
  const views = [
    request.snapshot.halo,
    request.snapshot.descriptorOcclusion,
    request.snapshot.descriptorFaces,
  ] as const;
  const buffers: ArrayBuffer[] = [];
  const unique = new Set<ArrayBuffer>();
  for (const view of views) {
    if (!isTransferableArrayBuffer(view.buffer)) {
      throw new TypeError("Voxel mesh request uses a non-transferable shared buffer");
    }
    if (unique.has(view.buffer)) {
      throw new TypeError("Voxel mesh request arrays must not share a transfer buffer");
    }
    unique.add(view.buffer);
    buffers.push(view.buffer);
  }
  return buffers;
}

/** CPU-only request implementation, kept separate from the Worker global for tests. */
// 中文：同步执行一次网格化（Worker 与测试共用）。
export function runVoxelMeshRequest(request: VoxelMeshRequest): VoxelMeshSuccess {
  if (request?.type !== "mesh" || !hasVoxelMeshCorrelation(request)) {
    throw new TypeError("Invalid voxel mesh request metadata");
  }
  const quads = greedyMesh(unpackVoxelMeshSnapshot(request.snapshot));
  const geometries = Array.from(
    emitGreedyGeometry(quads),
    ([mergeKey, geometry]): VoxelMeshGeometry => ({ mergeKey, ...geometry }),
  );
  return {
    type: "meshed",
    session: request.session,
    requestId: request.requestId,
    chunkKey: request.chunkKey,
    chunkRevision: request.chunkRevision,
    haloRevisions: request.haloRevisions,
    quadCount: quads.length,
    geometries,
  };
}

export function voxelMeshTransferList(result: VoxelMeshSuccess): ArrayBuffer[] {
  const buffers: ArrayBuffer[] = [];
  for (const geometry of result.geometries) {
    for (const view of [geometry.positions, geometry.normals, geometry.uvs, geometry.indices]) {
      if (!(view.buffer instanceof ArrayBuffer)) {
        throw new TypeError("Voxel mesh geometry uses a non-transferable shared buffer");
      }
      buffers.push(view.buffer);
    }
  }
  return buffers;
}

export function voxelMeshFailure(request: VoxelMeshRequest, error: unknown): VoxelMeshFailure {
  return {
    type: "error",
    session: request.session,
    requestId: request.requestId,
    chunkKey: request.chunkKey,
    chunkRevision: request.chunkRevision,
    haloRevisions: request.haloRevisions,
    message: error instanceof Error ? error.message : String(error),
  };
}
