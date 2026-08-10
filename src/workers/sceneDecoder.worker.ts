/// <reference lib="webworker" />
import { readActorHeader } from "../data/ActorRecordReader";
import { decodeActors } from "./decodeActors";
import type { DecodeFailure, DecodeRequest, DecodeResponse } from "./sceneDecoder.types";

self.onmessage = (event: MessageEvent<DecodeRequest>) => {
  const { generation, actorBuffer, paintableItemIds, dyeMasks } = event.data;
  try {
    const chunks = decodeActors(actorBuffer, paintableItemIds ?? null, dyeMasks ?? null);
    const response: DecodeResponse = { type: "decoded", generation, result: { chunks, count: readActorHeader(actorBuffer).count } };
    const transfer = chunks.flatMap((chunk) => [chunk.matrices.buffer, chunk.colors.buffer, chunk.recordIndexes.buffer, chunk.itemIds.buffer]);
    self.postMessage(response, transfer);
  } catch (error) {
    const response: DecodeFailure = { type: "error", generation, message: error instanceof Error ? error.message : String(error) };
    self.postMessage(response);
  }
};
