/// <reference lib="webworker" />

// 中文：体素网格化 Worker 入口，请求/响应均为纯数据。
import {
  runVoxelMeshRequest,
  voxelMeshFailure,
  voxelMeshTransferList,
  type VoxelMeshRequest,
} from "../scene/voxels/voxelMesherProtocol";

self.onmessage = (event: MessageEvent<VoxelMeshRequest>) => {
  // 中文：失败走统一的 failure 响应，让主线程能归属到原请求。
  const request = event.data;
  try {
    const result = runVoxelMeshRequest(request);
    self.postMessage(result, voxelMeshTransferList(result));
  } catch (error) {
    self.postMessage(voxelMeshFailure(request, error));
  }
};
