/// <reference lib="webworker" />
// 中文：场景解码 Worker 入口，接收 UGCA 字节并回传分块与体素批次。
import { readActorHeader } from "../data/ActorRecordReader";
import { decodeActorScene, decodedActorTransferList } from "./decodeActors";
import type { DecodeFailure, DecodeRequest, DecodeResponse } from "./sceneDecoder.types";

self.onmessage = (event: MessageEvent<DecodeRequest>) => {
  // 中文：无论成功或失败，都把源缓冲区所有权原样交回主线程。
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
