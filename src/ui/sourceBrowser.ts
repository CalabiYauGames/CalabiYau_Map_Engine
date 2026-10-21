// 中文：文件浏览通用工具：列表统计、面包屑上一级、根目录失效判断。
import type { SourceDirectory, SourceDirectorySummary, SourceListing } from "../api/contracts";

export function listingSummary(listing: Pick<SourceListing, "directories" | "sources" | "summary">): SourceDirectorySummary {
  return {
    directoryCount: listing.summary.directoryCount ?? listing.directories.length,
    sourceCount: listing.summary.sourceCount ?? listing.sources.length,
  };
}

export function parentDirectoryId(breadcrumbs: SourceDirectory[], currentDirectoryId: string): string | null {
  const currentIndex = breadcrumbs.findIndex((item) => item.directoryId === currentDirectoryId);
  if (currentIndex <= 0) return null;
  return breadcrumbs[currentIndex - 1]?.directoryId ?? null;
}

export function requiresRootRefresh(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "DIRECTORY_NOT_FOUND" || code === "DIRECTORY_CHANGED";
}
