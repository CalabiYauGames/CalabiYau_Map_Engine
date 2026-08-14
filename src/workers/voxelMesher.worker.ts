/// <reference lib="webworker" />

import {
  runVoxelMeshRequest,
  voxelMeshFailure,
  voxelMeshTransferList,
  type VoxelMeshRequest,
} from "../scene/voxels/voxelMesherProtocol";

self.onmessage = (event: MessageEvent<VoxelMeshRequest>) => {
  const request = event.data;
  try {
    const result = runVoxelMeshRequest(request);
    self.postMessage(result, voxelMeshTransferList(result));
  } catch (error) {
    self.postMessage(voxelMeshFailure(request, error));
  }
};
