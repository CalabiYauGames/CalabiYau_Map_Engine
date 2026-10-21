// 中文：静态前端的配置与地图根目录列表，数据来自浏览器文件系统 API。
import type { ServerConfig, SourceDirectoryListing, SourceListResponse } from "./contracts";
import { fileSystemAccessSupported, listDirectory, listRoots } from "../fs/mapRoots";

/**
 * Static viewer configuration.
 *
 * The pure-frontend build has no backend to negotiate with, so limits are just
 * advisory ceilings for the UI and `available` reflects whether this browser
 * exposes the File System Access API at all.
 */
// 中文：返回固定配置，available 取决于浏览器是否支持 File System Access。
export function getConfig(_signal?: AbortSignal): Promise<ServerConfig> {
  return Promise.resolve({
    apiVersion: 1,
    defaultMapDirectory: "",
    available: fileSystemAccessSupported(),
    maxUploadBytes: 512 * 1024 * 1024,
    maxExportBytes: 512 * 1024 * 1024,
    exportTtlSeconds: 0,
    acceptedExtensions: [".cugc", ".data", ".ugcp"],
  });
}

/** The mounted map roots, backed by persisted File System Access handles. */
// 中文：列出已持久化保存的地图根目录。
export function listMaps(_signal?: AbortSignal): Promise<SourceListResponse> {
  return listRoots();
}

/** One directory level within a mounted root. */
// 中文：列出某个已挂载根目录下的一层子目录。
export function listMapDirectory(directoryId: string, signal?: AbortSignal): Promise<SourceDirectoryListing> {
  return listDirectory(directoryId, signal);
}
