export interface DecodedChunk {
  key: string;
  matrices: Float32Array;
  colors: Float32Array;
  recordIndexes: Uint32Array;
  /** Per-instance ItemID, so the scene can group instances by asset. */
  itemIds: Uint16Array;
  bounds: [number, number, number, number, number, number];
}

export interface DecodeResult {
  chunks: DecodedChunk[];
  count: number;
}

export interface DecodeRequest {
  type: "decode";
  generation: number;
  actorBuffer: ArrayBuffer;
  /** Paintable ItemIDs from the cooked item table, or null when it is absent. */
  paintableItemIds: number[] | null;
}

export interface DecodeResponse {
  type: "decoded";
  generation: number;
  result: DecodeResult;
}

export interface DecodeFailure {
  type: "error";
  generation: number;
  message: string;
}
