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

export interface DecodeResult {
  chunks: DecodedChunk[];
  /** Present on Worker decode results; optional for the legacy synchronous path. */
  voxelBatches?: VoxelSourceBatch[];
  count: number;
}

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

export interface DecodeResponse {
  type: "decoded";
  generation: number;
  /** Returned ownership of the source transferred with `DecodeRequest`. */
  actorBuffer: ArrayBuffer;
  result: DecodeResult;
}

export interface DecodeFailure {
  type: "error";
  generation: number;
  /** Returned when decoding failed normally; a terminated Worker cannot return it. */
  actorBuffer: ArrayBuffer;
  message: string;
}
