import { describe, expect, it } from "vitest";
import type { ImportedMap, MapSource, SourceDirectory } from "../api/contracts";
import {
  autoExpandTargets,
  directoryKey,
  directoryPathKey,
  mergeChildren,
  rootPathKey,
  sortRoots,
  toggleExpandedPaths,
} from "../ui/workspace/sourceTree";
import {
  closeWorkspaceMap,
  nextActiveAfterClose,
  reconcileWithCatalog,
  upsertWorkspaceMap,
  type WorkspaceMapEntry,
} from "../ui/workspace/workspaceMaps";

const ROOT_ID = "a".repeat(64);

function directory(name: string, relativePath: string, directoryId: string): SourceDirectory {
  return { directoryId, rootId: ROOT_ID, name, relativePath, parentDirectoryId: null, isRoot: false };
}

function source(name: string, modifiedAt: string): MapSource {
  return { sourceId: `source-${name}`, name, size: 64, modifiedAt };
}

function importedMap(sceneKey: string, name: string, dataExportSupported = true): ImportedMap {
  return {
    id: sceneKey.slice(0, 8),
    name,
    sourceSha256: sceneKey,
    sceneKey,
    revision: 0,
    manifestUrl: `/artifacts/scene-v1/${sceneKey}/manifest.json`,
    dataExportSupported,
  };
}

function entry(sceneKey: string, name: string): WorkspaceMapEntry {
  return {
    map: importedMap(sceneKey, name),
    origin: { kind: "source", sourceId: `source-${sceneKey}`, relativePath: `${name}.data` },
    openedAt: 1,
  };
}


describe("workspace source tree", () => {
  it("addresses directories by a key that outlives a per-process directoryId", () => {
    const child = directory("13170704", "13170704", "issued-once");
    expect(directoryKey(child)).toBe(directoryPathKey(ROOT_ID, "13170704"));
    expect(rootPathKey({ rootId: ROOT_ID })).toBe(directoryPathKey(ROOT_ID, ""));
    // The same directory reached through a restarted server keeps its key.
    expect(directoryKey(directory("13170704", "13170704", "issued-again"))).toBe(directoryKey(child));
  });

  it("sorts directories by name and maps newest first", () => {
    const merged = mergeChildren({
      directories: [directory("备份", "备份", "b"), directory("2", "2", "two"), directory("10", "10", "ten")],
      sources: [source("older.data", "2026-08-01T00:00:00Z"), source("newer.data", "2026-08-09T00:00:00Z")],
    });
    expect(merged.directories.map((item) => item.name)).toEqual(["2", "10", "备份"]);
    expect(merged.sources.map((item) => item.name)).toEqual(["newer.data", "older.data"]);
  });

  it("keeps the default root first", () => {
    const roots = sortRoots([
      { rootId: "b", directoryId: "b", directory: "C:/b", name: "B", available: true, isDefault: false },
      { rootId: "a", directoryId: "a", directory: "C:/a", name: "A", available: true, isDefault: true },
    ]);
    expect(roots.map((root) => root.name)).toEqual(["A", "B"]);
  });

  it("re-fetches only the children that were expanded before the reload", () => {
    const kept = directory("kept", "kept", "one");
    const collapsed = directory("collapsed", "collapsed", "two");
    const expanded = [directoryKey(kept), directoryPathKey(ROOT_ID, "gone")];
    expect(autoExpandTargets([kept, collapsed], expanded).map((item) => item.name)).toEqual(["kept"]);
  });

  it("toggles an expanded path without duplicating it", () => {
    const first = toggleExpandedPaths([], "key", true);
    expect(toggleExpandedPaths(first, "key", true)).toEqual(["key"]);
    expect(toggleExpandedPaths(first, "key", false)).toEqual([]);
  });
});

describe("workspace maps", () => {
  it("appends a new map and refreshes an open one in place", () => {
    const entries = [entry("one", "第一张"), entry("two", "第二张")];
    expect(upsertWorkspaceMap(entries, entry("three", "第三张")).map((item) => item.map.sceneKey))
      .toEqual(["one", "two", "three"]);
    const reopened = upsertWorkspaceMap(entries, {
      map: importedMap("one", "第一张", false),
      origin: { kind: "upload", fileName: "第一张.data" },
      openedAt: 99,
    });
    expect(reopened).toHaveLength(2);
    expect(reopened[0].map.dataExportSupported).toBe(false);
    expect(reopened[0].openedAt).toBe(1);
  });

  it("hands the active slot to the next map, then to the previous one", () => {
    const entries = [entry("one", "第一张"), entry("two", "第二张"), entry("three", "第三张")];
    expect(nextActiveAfterClose(entries, "two")).toBe("three");
    expect(nextActiveAfterClose(entries, "three")).toBe("two");
    expect(nextActiveAfterClose([entries[0]], "one")).toBeNull();
    expect(closeWorkspaceMap(entries, "two").map((item) => item.map.sceneKey)).toEqual(["one", "three"]);
  });

  it("flags maps the catalog no longer publishes and refreshes the rest", () => {
    const entries = [entry("one", "第一张"), { ...entry("two", "第二张"), unavailable: true }];
    const catalog = new Map([["two", importedMap("two", "第二张", false)]]);
    const reconciled = reconcileWithCatalog(entries, catalog);
    expect(reconciled[0].unavailable).toBe(true);
    expect(reconciled[1].unavailable).toBeUndefined();
    expect(reconciled[1].map.dataExportSupported).toBe(false);
  });

  it("leaves the workspace alone when the catalog cannot be read", () => {
    const entries = [entry("one", "第一张")];
    expect(reconcileWithCatalog(entries, null)).toEqual(entries);
  });
});
