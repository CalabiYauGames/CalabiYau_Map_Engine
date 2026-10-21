// 中文：场景解码 Worker 的请求/响应类型与产物结构。

// 中文：一个空间分块内的实例矩阵、颜色与来源记录索引。
export interface DecodedChunk {
  key: string;
  matrices: Float32Array;
  colors: Float32Array;
  recordIndexes: Uint32Array;
  /** Per-instance ItemID, so the scene can group instances by asset. */
  itemIds: Uint16Array;
  bounds: [number, number, number, number, number, number];
}

/** Compact, chunk-local sources for the voxel meshing path. */
// 中文：体素网格合并用的紧凑分块源数据，格子坐标为分块内局部值。
export interface VoxelSourceBatch {
  key: string;
  /** Global integer cell represented by local cell `[0, 0, 0]`. */
  origin: [number, number, number];
  /** Original UGCA record indexes; these remain stable editor/source ids. */
  recordIndexes: Uint32Array;
  /** X/Y/Z local cell triples, each in `[0, 15]`. */
  cells: Uint16Array;
  itemIds: Uint16Array;
  /** Resolved instance colour as RGB bytes. */
  colors: Uint8Array;
  /** Reserved cube-orientation code. Currently zero until its game mapping is proven. */
  rotations: Uint8Array;
}

// 中文：解码产物：普通演员分块与可选的体素批次。
export interface DecodeResult {
  chunks: DecodedChunk[];
  /** Present on Worker decode results; optional for the legacy synchronous path. */
  voxelBatches?: VoxelSourceBatch[];
  count: number;
}

// 中文：解码请求；白名单与染料掩码可为空。
export interface DecodeRequest {
  type: "decode";
  generation: number;
  actorBuffer: ArrayBuffer;
  /** Paintable ItemIDs from the cooked item table, or null when it is absent. */
  paintableItemIds: number[] | null;
  /**
   * `[ItemID, M]` for every block that keeps part of its own colour under dye.
   *
   * Only the exceptions travel: a block at M = 1 multiplies its material by the
   * dye and needs no entry. See `instanceColor`.
   */
  dyeMasks: [number, number][] | null;
  /** Strict resource whitelist; records still have to pass transform checks. */
  eligibleItemIds: number[] | null;
}

// 中文：解码成功响应，带回源缓冲区所有权。
export interface DecodeResponse {
  type: "decoded";
  generation: number;
  /** Returned ownership of the source transferred with `DecodeRequest`. */
  actorBuffer: ArrayBuffer;
  result: DecodeResult;
}

// 中文：解码失败也会归还源缓冲区。
export interface DecodeFailure {
  type: "error";
  generation: number;
  /** Returned when decoding failed normally; a terminated Worker cannot return it. */
  actorBuffer: ArrayBuffer;
  message: string;
}
