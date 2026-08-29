import { describe, expect, it } from "vitest";
import type { ImportedMap, MapSource, SourceDirectory, SourceRoot } from "../api/contracts";
import {
  authoringFileKind,
  copyEntryName,
  entryNameError,
  freeEntryName,
  hasPrefabPackageExtension,
  hasProjectExtension,
  isFileDirectoryEntry,
  splitFileName,
  withPrefabPackageExtension,
  withMapExtension,
  withProjectExtension,
} from "../fs/entryNames";
import type { PathChange } from "../fs/mapRoots";
import {
  cameraViewFor,
  rememberCameraView,
  remapCameraViews,
  CAMERA_VIEW_MEMORY,
  type CameraViews,
} from "../ui/workspace/cameraViews";
import { pathKeyForEntryId, remapExpandedPaths } from "../ui/workspace/sourceTree";
import {
  applySelectionClick,
  canDropInto,
  flattenTree,
  isUnderId,
  newEntryTarget,
  nodeForDirectory,
  nodeForRoot,
  nodeForSource,
  pruneSelection,
  remapIdThrough,
  type TreeNodeRef,
} from "../ui/workspace/treeSelection";
import {
  markWorkspaceMissing,
  remapWorkspacePaths,
  type WorkspaceMapEntry,
} from "../ui/workspace/workspaceMaps";

const ROOT: SourceRoot = { rootId: "R", directoryId: "R::", directory: "C:/Maps", name: "Maps", available: true, isDefault: true };

function directory(name: string, relativePath: string, parentDirectoryId = "R::"): SourceDirectory {
  return { directoryId: `R::${relativePath}`, rootId: "R", name, relativePath, parentDirectoryId, isRoot: false };
}

function source(name: string, relativePath: string): MapSource {
  return { sourceId: `R::${relativePath}`, name, relativePath, size: 8, modifiedAt: "2026-08-11T00:00:00Z" };
}

function importedMap(sceneKey: string, name: string): ImportedMap {
  return {
    id: sceneKey,
    name,
    sourceSha256: sceneKey,
    sceneKey,
    revision: 0,
    manifestUrl: `/artifacts/scene-v1/${sceneKey}/manifest.json`,
    dataExportSupported: true,
  };
}

function opened(sceneKey: string, relativePath: string): WorkspaceMapEntry {
  return {
    map: importedMap(sceneKey, relativePath),
    origin: { kind: "source", sourceId: `R::${relativePath}`, relativePath },
    openedAt: 1,
  };
}

describe("entry names", () => {
  it("rejects what Windows will not store", () => {
    expect(entryNameError("", "directory")).toMatch(/不能为空/);
    expect(entryNameError("备份/旧", "directory")).toMatch(/不能包含/);
    expect(entryNameError('地图"一"', "directory")).toMatch(/不能包含/);
    expect(entryNameError("..", "directory")).toMatch(/「\.」/);
    expect(entryNameError("备份 ", "directory")).toMatch(/空格或点结尾/);
    expect(entryNameError("备份.", "directory")).toMatch(/空格或点结尾/);
    expect(entryNameError("CON", "directory")).toMatch(/保留的设备名/);
    expect(entryNameError("nul.data", "file")).toMatch(/保留的设备名/);
    expect(entryNameError("x".repeat(200), "directory")).toMatch(/不能超过/);
  });

  it("accepts ordinary names, Chinese and spaces included", () => {
    expect(entryNameError("我的关卡 (2)", "directory")).toBeNull();
    expect(entryNameError("13_2026.08.11-09.14.02_我的地图.data", "file")).toBeNull();
  });

  it("holds map files to their extension, since the tree lists nothing else", () => {
    expect(entryNameError("我的地图", "file")).toMatch(/\.data/);
    expect(entryNameError(".data", "file")).toMatch(/只有扩展名/);
    expect(entryNameError("我的地图.DATA", "file")).toBeNull();
    expect(withMapExtension("我的地图")).toBe("我的地图.data");
    expect(withMapExtension("我的地图.DATA")).toBe("我的地图.DATA");
  });

  it("keeps project, native export and Prefab package extensions distinct", () => {
    expect(entryNameError("project.cugc", "file", "project")).toBeNull();
    expect(entryNameError("project.data", "file", "project")).toContain(".cugc");
    expect(entryNameError("object.ugcp", "file", "prefab-package")).toBeNull();
    expect(withProjectExtension("project")).toBe("project.cugc");
    expect(withPrefabPackageExtension("object")).toBe("object.ugcp");
    expect(hasProjectExtension("A.CUGC")).toBe(true);
    expect(hasPrefabPackageExtension("A.UGCP")).toBe(true);
    expect(authoringFileKind("map.data")).toBe("data");
    expect(authoringFileKind("map.cugc")).toBe("project");
    expect(authoringFileKind("prefab.ugcp")).toBe("prefab-package");
    expect(isFileDirectoryEntry("map.cugc")).toBe(true);
    expect(isFileDirectoryEntry("map.data")).toBe(true);
    expect(isFileDirectoryEntry("prefab.ugcp")).toBe(true);
  });

  it("splits a name where a suffix has to go", () => {
    expect(splitFileName("alpha.data")).toEqual({ stem: "alpha", extension: ".data" });
    expect(splitFileName("13_2026.08.11_图.data")).toEqual({ stem: "13_2026.08.11_图", extension: ".data" });
    expect(splitFileName("备份")).toEqual({ stem: "备份", extension: "" });
  });

  it("invents free names case-insensitively, the way the disk compares them", () => {
    expect(freeEntryName([], "alpha.data")).toBe("alpha.data");
    expect(freeEntryName(["ALPHA.DATA"], "alpha.data")).toBe("alpha (2).data");
    expect(freeEntryName(["alpha.data", "alpha (2).data"], "alpha.data")).toBe("alpha (3).data");
    expect(copyEntryName(["alpha.data"], "alpha.data")).toBe("alpha 副本.data");
    expect(copyEntryName(["alpha.data", "alpha 副本.data"], "alpha.data")).toBe("alpha 副本 2.data");
    expect(copyEntryName(["备份"], "备份")).toBe("备份 副本");
  });
});

describe("tree rows", () => {
  const children = new Map([
    ["R|", { directories: [directory("sub", "sub")], sources: [source("a.data", "a.data")] }],
    ["R|sub", { directories: [], sources: [source("b.data", "sub/b.data")] }],
  ]);

  it("walks only what is unfolded, folders before files", () => {
    expect(flattenTree([ROOT], (key) => children.get(key), ["R|", "R|sub"]).map((row) => row.id))
      .toEqual(["R::", "R::sub", "R::sub/b.data", "R::a.data"]);
    expect(flattenTree([ROOT], (key) => children.get(key), ["R|"]).map((row) => row.id))
      .toEqual(["R::", "R::sub", "R::a.data"]);
    expect(flattenTree([ROOT], (key) => children.get(key), []).map((row) => row.id)).toEqual(["R::"]);
  });

  it("leaves out a root that cannot be read", () => {
    expect(flattenTree([{ ...ROOT, available: false }], (key) => children.get(key), ["R|"])).toEqual([]);
  });

  it("keeps a file's parent, which is what the commands write into", () => {
    const rows = flattenTree([ROOT], (key) => children.get(key), ["R|", "R|sub"]);
    expect(rows.find((row) => row.id === "R::sub/b.data")).toMatchObject({ kind: "file", parentDirectoryId: "R::sub", rootId: "R" });
    expect(rows.find((row) => row.id === "R::sub")).toMatchObject({ kind: "directory", isRoot: false });
    expect(rows[0]).toMatchObject({ isRoot: true, relativePath: "", parentDirectoryId: null });
  });
});

describe("tree selection", () => {
  const order = ["R::", "R::sub", "R::sub/b.data", "R::a.data"];

  it("replaces on a plain click and toggles on Ctrl", () => {
    const first = applySelectionClick({ ids: [], anchorId: null }, order, "R::sub", {});
    expect(first).toEqual({ ids: ["R::sub"], anchorId: "R::sub" });
    const held = applySelectionClick(first, order, "R::a.data", { ctrl: true });
    expect(held.ids).toEqual(["R::sub", "R::a.data"]);
    expect(applySelectionClick(held, order, "R::sub", { ctrl: true }).ids).toEqual(["R::a.data"]);
    expect(applySelectionClick(held, order, "R::", {}).ids).toEqual(["R::"]);
  });

  it("takes the run between the anchor and the click, in either direction", () => {
    const anchored = { ids: ["R::sub"], anchorId: "R::sub" };
    expect(applySelectionClick(anchored, order, "R::a.data", { shift: true }).ids)
      .toEqual(["R::sub", "R::sub/b.data", "R::a.data"]);
    // The anchor stays put, so widening and narrowing the range both work.
    const widened = applySelectionClick(anchored, order, "R::", { shift: true });
    expect(widened).toEqual({ ids: ["R::", "R::sub"], anchorId: "R::sub" });
    expect(applySelectionClick(widened, order, "R::sub/b.data", { shift: true }).ids)
      .toEqual(["R::sub", "R::sub/b.data"]);
  });

  it("falls back to a plain click when the anchor has gone", () => {
    expect(applySelectionClick({ ids: [], anchorId: "R::gone" }, order, "R::sub", { shift: true }))
      .toEqual({ ids: ["R::sub"], anchorId: "R::sub" });
  });

  it("drops rows that are no longer on screen", () => {
    const selection = { ids: ["R::sub", "R::a.data"], anchorId: "R::a.data" };
    expect(pruneSelection(selection, ["R::sub"])).toEqual({ ids: ["R::sub"], anchorId: null });
    expect(pruneSelection(selection, order)).toBe(selection);
  });
});

describe("drag targets", () => {
  const root = nodeForRoot(ROOT);
  const folder = nodeForDirectory(directory("sub", "sub"));
  const inner = nodeForDirectory(directory("inner", "sub/inner", "R::sub"));
  const topFile = nodeForSource(source("a.data", "a.data"), "R", "R::");
  const innerFile = nodeForSource(source("b.data", "sub/b.data"), "R", "R::sub");

  it("takes a file into a folder it is not already in", () => {
    expect(canDropInto([topFile], folder)).toBe(true);
    expect(canDropInto([innerFile], root)).toBe(true);
  });

  it("refuses the folder itself, its own descendants, and files", () => {
    expect(canDropInto([folder], folder)).toBe(false);
    expect(canDropInto([folder], inner)).toBe(false);
    expect(canDropInto([topFile], innerFile)).toBe(false);
    expect(canDropInto([], folder)).toBe(false);
    expect(canDropInto([topFile], null)).toBe(false);
  });

  it("refuses a drop that would change nothing", () => {
    expect(canDropInto([topFile], root)).toBe(false);
    expect(canDropInto([innerFile], folder)).toBe(false);
    // One row that would move is enough to make the drop worth offering.
    expect(canDropInto([topFile, innerFile], root)).toBe(true);
  });
});

describe("following renamed paths", () => {
  const renamedFile: PathChange = { kind: "file", from: "R::a.data", to: "R::第一张.data" };
  const renamedFolder: PathChange = { kind: "directory", from: "R::sub", to: "R::关卡" };

  it("rewrites an id and everything under it, without catching a similar name", () => {
    expect(remapIdThrough("R::a.data", [renamedFile])).toBe("R::第一张.data");
    expect(remapIdThrough("R::sub/b.data", [renamedFolder])).toBe("R::关卡/b.data");
    expect(remapIdThrough("R::subway/b.data", [renamedFolder])).toBe("R::subway/b.data");
    expect(isUnderId("R::subway", "R::sub")).toBe(false);
    expect(isUnderId("R::sub", "R::sub")).toBe(true);
  });

  it("moves the unfolded folders with it", () => {
    expect(pathKeyForEntryId("R::sub/inner")).toBe("R|sub/inner");
    expect(remapExpandedPaths(["R|", "R|sub", "R|sub/inner", "R|other"], "R|sub", "R|关卡"))
      .toEqual(["R|", "R|关卡", "R|关卡/inner", "R|other"]);
    // A move can land a folder where a key for that path already existed.
    expect(remapExpandedPaths(["R|sub", "R|关卡"], "R|sub", "R|关卡")).toEqual(["R|关卡"]);
  });

  it("points open maps at the file's new name or folder", () => {
    const entries = [opened("one", "a.data"), opened("two", "sub/b.data"), opened("three", "other.data")];
    const moved = remapWorkspacePaths(entries, [renamedFile, renamedFolder]);
    expect(moved[0].origin).toEqual({ kind: "source", sourceId: "R::第一张.data", relativePath: "第一张.data", fileKind: "data" });
    expect(moved[1].origin).toEqual({ kind: "source", sourceId: "R::关卡/b.data", relativePath: "关卡/b.data", fileKind: "data" });
    expect(moved[2]).toBe(entries[2]);
  });

  it("leaves a map that came from the old uploader alone", () => {
    const upload: WorkspaceMapEntry = { map: importedMap("four", "旧图"), origin: { kind: "upload", fileName: "a.data" }, openedAt: 1 };
    expect(remapWorkspacePaths([upload], [renamedFile])[0]).toBe(upload);
  });

  it("flags the maps whose files have just been deleted, folders included", () => {
    const entries = [opened("one", "a.data"), opened("two", "sub/b.data")];
    const marked = markWorkspaceMissing(entries, ["R::sub"]);
    expect(marked[0].unavailable).toBeUndefined();
    expect(marked[1].unavailable).toBe(true);
  });
});

describe("where a new entry goes", () => {
  const folder = nodeForDirectory(directory("sub", "sub"));
  const file = nodeForSource(source("b.data", "sub/b.data"), "R", "R::sub");

  it("uses the selected folder, a selected file's folder, or the default root", () => {
    expect(newEntryTarget([folder], "R::")).toBe("R::sub");
    expect(newEntryTarget([file], "R::")).toBe("R::sub");
    expect(newEntryTarget([], "R::")).toBe("R::");
    expect(newEntryTarget([], null)).toBeNull();
  });

  it("follows the last row of a multi-selection, which is the one just clicked", () => {
    const rows: TreeNodeRef[] = [file, folder];
    expect(newEntryTarget(rows, "R::")).toBe("R::sub");
  });
});

/**
 * The camera views the workspace carries across a reload.
 *
 * Persisted, so two things have to hold that would not matter in memory: the
 * record cannot grow without bound, and what comes back off disk cannot be
 * trusted to be a pose at all.
 */
describe("camera views", () => {
  const pose = (x: number) => ({ position: [x, 1, x] as [number, number, number], target: [0, 0, 0] as [number, number, number] });

  it("keeps the newest and forgets the oldest", () => {
    let views: CameraViews = {};
    for (let index = 0; index < CAMERA_VIEW_MEMORY + 4; index += 1) views = rememberCameraView(views, `R::${index}.data`, pose(index));
    const keys = Object.keys(views);
    expect(keys).toHaveLength(CAMERA_VIEW_MEMORY);
    expect(keys[0]).toBe("R::4.data");
    expect(keys[keys.length - 1]).toBe(`R::${CAMERA_VIEW_MEMORY + 3}.data`);
  });

  it("moves a view it already holds to the front rather than duplicating it", () => {
    const first = rememberCameraView(rememberCameraView({}, "R::a.data", pose(1)), "R::b.data", pose(2));
    const again = rememberCameraView(first, "R::a.data", pose(9));
    expect(Object.keys(again)).toEqual(["R::b.data", "R::a.data"]);
    expect(again["R::a.data"].position[0]).toBe(9);
  });

  it("refuses a pose that did not survive the round trip", () => {
    const views = { "R::a.data": pose(3) } as CameraViews;
    expect(cameraViewFor(views, "R::a.data")).toEqual(pose(3));
    expect(cameraViewFor(views, "R::missing.data")).toBeNull();
    // What a hand-edited or half-written payload looks like.
    expect(cameraViewFor({ "R::a.data": { position: [1, 2], target: [0, 0, 0] } } as unknown as CameraViews, "R::a.data")).toBeNull();
    expect(cameraViewFor({ "R::a.data": { position: [NaN, 0, 0], target: [0, 0, 0] } } as unknown as CameraViews, "R::a.data")).toBeNull();
    expect(cameraViewFor({ "R::a.data": null } as unknown as CameraViews, "R::a.data")).toBeNull();
  });

  it("follows a renamed file, and everything inside a renamed folder", () => {
    const views = { "R::a.data": pose(1), "R::sub/b.data": pose(2), "R::other.data": pose(3) } as CameraViews;
    const changes: PathChange[] = [
      { kind: "file", from: "R::a.data", to: "R::第一张.data" },
      { kind: "directory", from: "R::sub", to: "R::关卡" },
    ];
    expect(Object.keys(remapCameraViews(views, changes)).sort())
      .toEqual(["R::关卡/b.data", "R::other.data", "R::第一张.data"].sort());
  });
});
