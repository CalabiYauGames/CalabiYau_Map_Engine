/// <reference lib="webworker" />
import { readActorHeader } from "../data/ActorRecordReader";
import { decodeActorScene, decodedActorTransferList } from "./decodeActors";
import type { DecodeFailure, DecodeRequest, DecodeResponse } from "./sceneDecoder.types";

self.onmessage = (event: MessageEvent<DecodeRequest>) => {
  const { generation, actorBuffer, paintableItemIds, dyeMasks, eligibleItemIds } = event.data;
  try {
    const decoded = decodeActorScene(
      actorBuffer,
      paintableItemIds ?? null,
      dyeMasks ?? null,
      eligibleItemIds ?? null,
    );
    const response: DecodeResponse = {
      type: "decoded",
      generation,
      actorBuffer,
      result: {
        chunks: decoded.chunks,
        voxelBatches: decoded.voxelBatches,
        count: readActorHeader(actorBuffer).count,
      },
    };
    self.postMessage(response, [actorBuffer, ...decodedActorTransferList(decoded)]);
  } catch (error) {
    const response: DecodeFailure = {
      type: "error",
      generation,
      actorBuffer,
      message: error instanceof Error ? error.message : String(error),
    };
    self.postMessage(response, [actorBuffer]);
  }
};
