import type { ServerConfig, SourceDirectoryListing, SourceListResponse } from "./contracts";
import { fileSystemAccessSupported, listDirectory, listRoots } from "../fs/mapRoots";

/**
 * Static viewer configuration.
 *
 * The pure-frontend build has no backend to negotiate with, so limits are just
 * advisory ceilings for the UI and `available` reflects whether this browser
 * exposes the File System Access API at all.
 */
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
export function listMaps(_signal?: AbortSignal): Promise<SourceListResponse> {
  return listRoots();
}

/** One directory level within a mounted root. */
export function listMapDirectory(directoryId: string, signal?: AbortSignal): Promise<SourceDirectoryListing> {
  return listDirectory(directoryId, signal);
}
