import { describe, expect, it } from "vitest";
import type { SourceDirectory } from "../api/contracts";
import { listingSummary, parentDirectoryId, requiresRootRefresh } from "../ui/sourceBrowser";

const rootDirectory: SourceDirectory = {
  directoryId: "root-id",
  rootId: "root-id",
  name: "UGCMap",
  relativePath: "",
  parentDirectoryId: null,
  isRoot: true,
};

const childDirectory: SourceDirectory = {
  directoryId: "folder-id",
  rootId: "root-id",
  name: "13170704",
  relativePath: "13170704",
  parentDirectoryId: "root-id",
  isRoot: false,
};

describe("source browser", () => {
  it("keeps a directory-only root visible as a non-empty preview", () => {
    expect(listingSummary({ directories: [childDirectory], sources: [], summary: { directoryCount: 1, sourceCount: 0 } })).toEqual({ directoryCount: 1, sourceCount: 0 });
  });

  it("uses the direct leaf summary and finds its parent breadcrumb", () => {
    expect(listingSummary({ directories: [], sources: [{ sourceId: "map", name: "map.data", size: 64, modifiedAt: "2026-08-09T00:00:00Z" }], summary: { directoryCount: 0, sourceCount: 1 } })).toEqual({ directoryCount: 0, sourceCount: 1 });
    expect(parentDirectoryId([rootDirectory, childDirectory], "folder-id")).toBe("root-id");
    expect(parentDirectoryId([rootDirectory], "root-id")).toBeNull();
  });

  it("returns to the root list when a directory handle is invalidated", () => {
    expect(requiresRootRefresh({ code: "DIRECTORY_NOT_FOUND" })).toBe(true);
    expect(requiresRootRefresh({ code: "DIRECTORY_CHANGED" })).toBe(true);
    expect(requiresRootRefresh({ code: "SOURCE_CHANGED" })).toBe(false);
  });
});
