import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CUGC_LIMITS } from "../project/cugc";

// The FS provider resolves handles from IndexedDB, which does not exist off the
// browser; mock that layer so the enumeration/id/breadcrumb logic is testable.
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../fs/idb", () => ({
  putRoot: async (root: { rootId: string }) => void store.set(root.rootId, root),
  getRoot: async (id: string) => store.get(id),
  listStoredRoots: async () => [...store.values()],
  deleteRoot: async (id: string) => void store.delete(id),
}));

import {
  createDirectory,
  createMapFile,
  deleteEntries,
  duplicateMapFile,
  FileSystemSourceError,
  listDirectory,
  listRoots,
  parentDirectoryId,
  prepareMapFileCreate,
  prepareMapFileWrite,
  readMapFile,
  renameEntry,
  saveMapFile,
  transferEntries,
  writeAllowed,
  writeMapFile,
} from "../fs/mapRoots";
import { existingCugcSaveTarget, newDirectoryCugcSaveTarget } from "../project/browserSaveTarget";
import {
  fingerprintSaveTarget,
  SaveCoordinator,
  SaveCoordinatorError,
  type SaveCandidateIdentity,
  type SaveTarget,
  type TargetFingerprint,
} from "../project/saveCoordinator";

type Entry = {
  kind: "file" | "directory";
  name: string;
  bytes?: Uint8Array;
  children?: Map<string, Entry>;
  reportedSize?: number;
  arrayBufferReads?: number;
};

function fileEntry(name: string, bytes: Uint8Array): Entry {
  return { kind: "file", name, bytes };
}

function directoryEntry(name: string, children: [string, Entry][] = []): Entry {
  return { kind: "directory", name, children: new Map(children) };
}

/**
 * A directory tree standing in for the disk.
 *
 * Handles are made on demand from the same `Entry` objects, so a write through
 * one handle is visible through every other -- which is what makes a rename
 * (copy into one handle, remove through another) testable at all. `withMove`
 * decides whether the handles carry Chrome's own `move()`, because the module
 * has to work both ways: no engine implements it for directories, and the
 * fallback path is the one every folder rename takes.
 */
function makeHandle(entry: Entry, withMove: boolean, parent?: Entry): FileSystemDirectoryHandle | FileSystemFileHandle {
  const move = withMove
    ? async (destination: FileSystemDirectoryHandle | string, name?: string) => {
      // Chrome ships this for files only; the fake refuses folders the same way.
      if (entry.kind !== "file") throw new Error("directories cannot be moved");
      const target = typeof destination === "string" ? parent : (destination as unknown as { entry: Entry }).entry;
      const nextName = typeof destination === "string" ? destination : name ?? entry.name;
      parent?.children?.delete(entry.name);
      entry.name = nextName;
      target?.children?.set(nextName, entry);
    }
    : undefined;

  if (entry.kind === "file") {
    return {
      kind: "file",
      name: entry.name,
      move,
      queryPermission: async () => "granted",
      requestPermission: async () => "granted",
      getFile: async () => ({
        size: entry.reportedSize ?? entry.bytes!.length,
        lastModified: 0,
        arrayBuffer: async () => {
          entry.arrayBufferReads = (entry.arrayBufferReads ?? 0) + 1;
          return entry.bytes!.buffer.slice(0);
        },
      }),
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => { entry.bytes = new Uint8Array(chunk); },
        close: async () => undefined,
        abort: async () => undefined,
      }),
    } as unknown as FileSystemFileHandle;
  }

  const children = entry.children!;
  return {
    kind: "directory",
    name: entry.name,
    entry,
    move,
    queryPermission: async () => "granted",
    requestPermission: async () => "granted",
    entries: async function* () {
      for (const [name, child] of [...children]) yield [name, makeHandle(child, withMove, entry)];
    },
    keys: async function* () {
      for (const name of [...children.keys()]) yield name;
    },
    getDirectoryHandle: async (name: string, options?: { create?: boolean }) => {
      let child = children.get(name);
      if (!child && options?.create) {
        child = directoryEntry(name);
        children.set(name, child);
      }
      if (!child || child.kind !== "directory") throw new Error("no dir");
      return makeHandle(child, withMove, entry) as FileSystemDirectoryHandle;
    },
    getFileHandle: async (name: string, options?: { create?: boolean }) => {
      let child = children.get(name);
      if (!child && options?.create) {
        child = fileEntry(name, new Uint8Array());
        children.set(name, child);
      }
      if (!child || child.kind !== "file") throw new Error("no file");
      return makeHandle(child, withMove, entry) as FileSystemFileHandle;
    },
    removeEntry: async (name: string, options?: { recursive?: boolean }) => {
      const child = children.get(name);
      if (!child) throw new Error("no entry");
      if (child.kind === "directory" && child.children!.size && !options?.recursive) throw new Error("not empty");
      children.delete(name);
    },
  } as unknown as FileSystemDirectoryHandle;
}

function seedRoot(withMove = false): Entry {
  const root = directoryEntry("Root", [
    ["alpha.data", fileEntry("alpha.data", new Uint8Array([1, 2, 3]))],
    ["notes.txt", fileEntry("notes.txt", new Uint8Array([0]))],
    ["sub", directoryEntry("sub", [["beta.DATA", fileEntry("beta.DATA", new Uint8Array([9, 9]))]])],
  ]);
  store.clear();
  store.set("R", { rootId: "R", name: "Root", handle: makeHandle(root, withMove), addedAt: 1, isDefault: true });
  return root;
}

/** Every path under a folder, so a whole subtree can be asserted at once. */
function pathsOf(entry: Entry, prefix = ""): string[] {
  return [...entry.children!].flatMap(([name, child]) => {
    const path = prefix ? `${prefix}/${name}` : name;
    return child.kind === "directory" ? [path, ...pathsOf(child, path)] : [path];
  });
}

describe("file system map provider", () => {
  it("lists a mounted root", async () => {
    seedRoot();
    const roots = await listRoots();
    expect(roots.roots).toHaveLength(1);
    expect(roots.roots[0]).toMatchObject({ rootId: "R", name: "Root", available: true, directoryId: "R::", isDefault: true });
  });

  it("enumerates only .data files and subdirectories", async () => {
    seedRoot();
    const top = await listDirectory("R::");
    expect(top.directories.map((d) => d.relativePath)).toEqual(["sub"]);
    expect(top.sources.map((s) => s.name)).toEqual(["alpha.data"]); // notes.txt excluded
    expect(top.sources[0].sourceId).toBe("R::alpha.data");
    expect(top.breadcrumbs.map((b) => b.directoryId)).toEqual(["R::"]);
  });

  it("enumerates projects and UGCP packages beside native import files", async () => {
    const root = seedRoot();
    root.children!.set("castle.cugc", fileEntry("castle.cugc", new Uint8Array([0x50, 0x4b])));
    root.children!.set("bridge.UGCP", fileEntry("bridge.UGCP", new Uint8Array([0x50, 0x4b, 0x03, 0x04])));
    const top = await listDirectory("R::");
    expect(top.sources.map((source) => source.name)).toEqual(["alpha.data", "castle.cugc", "bridge.UGCP"]);
    expect(top.sources.find((source) => source.name === "castle.cugc")?.fileKind).toBe("cugc");
    expect(top.sources.find((source) => source.name === "bridge.UGCP")?.fileKind).toBe("ugcp");
    expect(top.sources.find((source) => source.name === "alpha.data")?.fileKind).toBeUndefined();
    expect((await readMapFile("R::castle.cugc")).name).toBe("castle");
    expect((await readMapFile("R::bridge.UGCP")).name).toBe("bridge");
  });

  it("descends into a subdirectory with correct breadcrumbs (case-insensitive .data)", async () => {
    seedRoot();
    const sub = await listDirectory("R::sub");
    expect(sub.sources.map((s) => s.sourceId)).toEqual(["R::sub/beta.DATA"]);
    expect(sub.breadcrumbs.map((b) => b.relativePath)).toEqual(["", "sub"]);
    expect(sub.currentDirectory.relativePath).toBe("sub");
  });

  it("reads a nested map file by id", async () => {
    seedRoot();
    const file = await readMapFile("R::sub/beta.DATA");
    expect(new Uint8Array(file.bytes)).toEqual(new Uint8Array([9, 9]));
    expect(file.name).toBe("beta");
  });

  it("rejects an oversized directory file before calling arrayBuffer", async () => {
    const root = seedRoot();
    const oversized = fileEntry("oversized.cugc", Uint8Array.of(1));
    oversized.reportedSize = DEFAULT_CUGC_LIMITS.maxInputBytes + 1;
    root.children!.set(oversized.name, oversized);

    await expect(readMapFile("R::oversized.cugc")).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });
    expect(oversized.arrayBufferReads ?? 0).toBe(0);
  });
});

describe("creating entries", () => {
  it("creates a folder and describes it as a listing would", async () => {
    const root = seedRoot();
    const created = await createDirectory("R::sub", "备份");
    expect(created).toMatchObject({ directoryId: "R::sub/备份", rootId: "R", name: "备份", relativePath: "sub/备份", parentDirectoryId: "R::sub" });
    expect(pathsOf(root)).toContain("sub/备份");
  });

  it("writes a new map file and reports its size", async () => {
    const root = seedRoot();
    const created = await createMapFile("R::", "13_2026.08.11-09.14.02_新图.data", new Uint8Array([7, 7, 7, 7]));
    expect(created).toMatchObject({ sourceId: "R::13_2026.08.11-09.14.02_新图.data", size: 4 });
    expect(root.children!.get("13_2026.08.11-09.14.02_新图.data")!.bytes).toEqual(new Uint8Array([7, 7, 7, 7]));
  });

  it.each(["write", "close", "getFile"] as const)(
    "removes the newly-created leaf when %s fails",
    async (failureStage) => {
      const root = directoryEntry("Root");
      const originalError = new Error(`${failureStage} failed`);
      const abort = vi.fn(async () => undefined);
      const removeEntry = vi.fn(async (name: string) => {
        if (!root.children!.delete(name)) throw new Error("no entry");
      });
      const rootHandle = {
        kind: "directory",
        name: "Root",
        queryPermission: async () => "granted",
        requestPermission: async () => "granted",
        keys: async function* () {},
        getFileHandle: async (name: string, options?: { create?: boolean }) => {
          if (!options?.create) throw new Error("create required");
          const entry = fileEntry(name, new Uint8Array());
          root.children!.set(name, entry);
          return {
            kind: "file",
            name,
            createWritable: async () => ({
              write: async (chunk: Uint8Array) => {
                if (failureStage === "write") throw originalError;
                entry.bytes = Uint8Array.from(chunk);
              },
              close: async () => {
                if (failureStage === "close") throw originalError;
              },
              abort,
            }),
            getFile: async () => {
              if (failureStage === "getFile") throw originalError;
              return { size: entry.bytes!.length, lastModified: 0 };
            },
          } as unknown as FileSystemFileHandle;
        },
        removeEntry,
      } as unknown as FileSystemDirectoryHandle;
      store.clear();
      store.set("R", { rootId: "R", name: "Root", handle: rootHandle, addedAt: 1, isDefault: true });

      await expect(createMapFile("R::", "new.cugc", Uint8Array.of(1, 2, 3))).rejects.toBe(originalError);
      expect(removeEntry).toHaveBeenCalledOnce();
      expect(removeEntry).toHaveBeenCalledWith("new.cugc");
      expect(root.children!.has("new.cugc")).toBe(false);
      expect(abort).toHaveBeenCalledTimes(failureStage === "getFile" ? 0 : 1);
    },
  );

  it("refuses a name the folder already holds, whatever its case", async () => {
    seedRoot();
    await expect(createDirectory("R::", "Sub")).rejects.toThrow(/已存在/);
    await expect(createMapFile("R::", "ALPHA.DATA", new Uint8Array([1]))).rejects.toThrow(/已存在/);
  });

  /**
   * The id a generator needs to put its output *beside* the map it appended to,
   * which is what makes that copy addressable -- and therefore savable -- after
   * the app opens it. A map at the root of a mount answers with the root itself.
   */
  it("names the folder that holds a map, so a copy can land next to it", async () => {
    const root = seedRoot();
    expect(parentDirectoryId("R::sub/beta.DATA")).toBe("R::sub");
    expect(parentDirectoryId("R::alpha.data")).toBe("R::");
    const created = await createMapFile(parentDirectoryId("R::sub/beta.DATA"), "13_2026.08.11-09.14.02_副本.data", new Uint8Array([5]));
    expect(created.sourceId).toBe("R::sub/13_2026.08.11-09.14.02_副本.data");
    expect(pathsOf(root)).toContain("sub/13_2026.08.11-09.14.02_副本.data");
  });
});

describe("renaming and moving", () => {
  it.each([["with move()", true], ["by copying", false]])("renames a file %s", async (_label, withMove) => {
    const root = seedRoot(withMove as boolean);
    const change = await renameEntry({ kind: "file", id: "R::alpha.data" }, "第一张.data");
    expect(change).toEqual({ kind: "file", from: "R::alpha.data", to: "R::第一张.data" });
    expect(pathsOf(root)).toContain("第一张.data");
    expect(pathsOf(root)).not.toContain("alpha.data");
    expect(root.children!.get("第一张.data")!.bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("renames a folder with everything in it, which no engine's move() does", async () => {
    const root = seedRoot(true);
    const change = await renameEntry({ kind: "directory", id: "R::sub" }, "关卡");
    expect(change.to).toBe("R::关卡");
    expect(pathsOf(root).sort()).toEqual(["alpha.data", "notes.txt", "关卡", "关卡/beta.DATA"].sort());
    expect(root.children!.get("关卡")!.children!.get("beta.DATA")!.bytes).toEqual(new Uint8Array([9, 9]));
  });

  it("refuses a rename onto an existing name but allows changing only the case", async () => {
    const root = seedRoot();
    await expect(renameEntry({ kind: "file", id: "R::alpha.data" }, "notes.txt")).rejects.toThrow(/已存在/);
    await renameEntry({ kind: "file", id: "R::alpha.data" }, "Alpha.data");
    expect(pathsOf(root)).toContain("Alpha.data");
  });

  it("moves entries into another folder and reports the new ids", async () => {
    const root = seedRoot();
    const changes = await transferEntries([{ kind: "file", id: "R::alpha.data" }], "R::sub", "move");
    expect(changes).toEqual([{ kind: "file", from: "R::alpha.data", to: "R::sub/alpha.data" }]);
    expect(pathsOf(root).sort()).toEqual(["notes.txt", "sub", "sub/alpha.data", "sub/beta.DATA"].sort());
  });

  it("treats a move back into the same folder as nothing at all", async () => {
    seedRoot();
    expect(await transferEntries([{ kind: "file", id: "R::alpha.data" }], "R::", "move")).toEqual([]);
  });

  it("refuses to put a folder inside itself", async () => {
    const root = seedRoot();
    await createDirectory("R::sub", "inner");
    await expect(transferEntries([{ kind: "directory", id: "R::sub" }], "R::sub/inner", "move")).rejects.toThrow(/自己/);
    expect(pathsOf(root)).toContain("sub/inner");
  });

  it("copies into another folder without moving anything", async () => {
    const root = seedRoot();
    expect(await transferEntries([{ kind: "file", id: "R::alpha.data" }], "R::sub", "copy")).toEqual([]);
    expect(pathsOf(root)).toContain("alpha.data");
    expect(root.children!.get("sub")!.children!.get("alpha.data")!.bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("names a copy that lands where it started", async () => {
    const root = seedRoot();
    await transferEntries([{ kind: "file", id: "R::alpha.data" }], "R::", "copy");
    expect(pathsOf(root)).toContain("alpha 副本.data");
  });

  it("duplicates a map beside itself, counting up when asked twice", async () => {
    const root = seedRoot();
    expect((await duplicateMapFile("R::alpha.data")).name).toBe("alpha 副本.data");
    expect((await duplicateMapFile("R::alpha.data")).name).toBe("alpha 副本 2.data");
    expect(root.children!.get("alpha 副本.data")!.bytes).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("duplicates a UGCP package without losing its type or bytes", async () => {
    const root = seedRoot();
    root.children!.set("bridge.ugcp", fileEntry("bridge.ugcp", new Uint8Array([9, 8, 7])));
    const duplicate = await duplicateMapFile("R::bridge.ugcp");
    expect(duplicate).toMatchObject({ name: "bridge 副本.ugcp", fileKind: "ugcp" });
    expect(root.children!.get("bridge 副本.ugcp")!.bytes).toEqual(new Uint8Array([9, 8, 7]));
  });
});

describe("deleting", () => {
  it("deletes files and whole folders, and says what went", async () => {
    const root = seedRoot();
    const removed = await deleteEntries([
      { kind: "file", id: "R::alpha.data" },
      { kind: "directory", id: "R::sub" },
    ]);
    expect(removed).toEqual(["R::alpha.data", "R::sub"]);
    expect(pathsOf(root)).toEqual(["notes.txt"]);
  });

  it("treats an entry that has already gone as deleted", async () => {
    const root = seedRoot();
    root.children!.delete("alpha.data");
    expect(await deleteEntries([{ kind: "file", id: "R::alpha.data" }])).toEqual(["R::alpha.data"]);
  });

  it("will not delete a mounted root itself", async () => {
    seedRoot();
    await expect(deleteEntries([{ kind: "directory", id: "R::" }])).rejects.toThrow(/地图目录本身/);
  });
});

/**
 * Which mode the grant is taken in.
 *
 * The browser's answer names a mode, and the two are not interchangeable to the
 * caller that matters most: 自动保存 is gated on the readwrite one and can never
 * ask for it, because `requestPermission` wants a user gesture and a timer has
 * none. So what the click that opens a map asks for is what autosave has for the
 * rest of the session -- and asking for read alone is the difference between the
 * feature running and it declining, silently, once per period.
 */
function seedGrantingRoot(held: string[], answer: PermissionState = "granted"): { asked: string[] } {
  const granted = new Set(held);
  const asked: string[] = [];
  const root = directoryEntry("Root", [["alpha.data", fileEntry("alpha.data", new Uint8Array([1, 2, 3]))]]);
  const handle = Object.assign(makeHandle(root, false) as FileSystemDirectoryHandle, {
    queryPermission: async ({ mode = "read" } = {}) => (granted.has(mode) ? "granted" : "prompt"),
    requestPermission: async ({ mode = "read" } = {}) => {
      asked.push(mode);
      if (answer !== "granted") return answer;
      granted.add(mode);
      // Write access implies read access, as it does in the browser.
      if (mode === "readwrite") granted.add("read");
      return "granted";
    },
  });
  store.clear();
  store.set("R", { rootId: "R", name: "Root", handle, addedAt: 1, isDefault: true });
  return { asked };
}

describe("directory permissions", () => {
  it("takes write access on the click that opens a map, so 自动保存 has some to use", async () => {
    const { asked } = seedGrantingRoot([]);
    expect(new Uint8Array((await readMapFile("R::alpha.data")).bytes)).toEqual(new Uint8Array([1, 2, 3]));
    // One prompt, and for the mode the app actually needs.
    expect(asked).toEqual(["readwrite"]);
    expect(await writeAllowed("R::alpha.data")).toBe(true);
  });

  it("asks for nothing when the grant is already in hand", async () => {
    const { asked } = seedGrantingRoot(["read", "readwrite"]);
    await readMapFile("R::alpha.data");
    expect(asked).toEqual([]);
  });

  it("still opens a map in a directory whose write access was refused", async () => {
    // Someone who wants to look and not be written to says no once. The map
    // opens anyway; it is 自动保存 that stays quiet, which is its own guard.
    const { asked } = seedGrantingRoot(["read"], "denied");
    expect(new Uint8Array((await readMapFile("R::alpha.data")).bytes)).toEqual(new Uint8Array([1, 2, 3]));
    expect(asked).toEqual(["readwrite"]);
    expect(await writeAllowed("R::alpha.data")).toBe(false);
  });

  it("reports a directory that cannot be read at all rather than opening nothing", async () => {
    seedGrantingRoot([], "denied");
    await expect(readMapFile("R::alpha.data")).rejects.toThrow(/未获授权/);
  });
});

describe("directory save error classification", () => {
  const projectBytes = (revision: number) => new TextEncoder().encode(JSON.stringify({
    projectId: "directory-save", persistedRevision: revision, commitId: `commit-${revision}`,
  }));
  const verify = (bytes: Uint8Array): SaveCandidateIdentity => JSON.parse(new TextDecoder().decode(bytes));

  function fixture() {
    const root = seedRoot();
    type PermissionHandle = FileSystemDirectoryHandle & Required<Pick<FileSystemHandle, "queryPermission" | "requestPermission">>;
    const handle = (store.get("R") as { handle: PermissionHandle }).handle;
    const getFileHandle = vi.spyOn(handle, "getFileHandle");
    const coordinator = new SaveCoordinator({ projectId: "directory-save", currentRevision: () => 1, verifier: verify });
    return {
      root, handle, getFileHandle, coordinator,
      save: (target: SaveTarget, expectedFingerprint: TargetFingerprint | null = null) => coordinator.save({
        snapshotRevision: 1,
        commitId: "commit-1",
        candidate: projectBytes(1),
        target,
        expectedFingerprint,
      }),
    };
  }

  it("prepares existing and new targets without reading bytes, opening streams or creating entries", async () => {
    const f = fixture();
    const existingHandle = await f.handle.getFileHandle("alpha.data");
    const createWritable = vi.spyOn(existingHandle, "createWritable");
    const getFile = vi.spyOn(existingHandle, "getFile");
    f.getFileHandle.mockResolvedValue(existingHandle).mockClear();
    const before = pathsOf(f.root);
    await prepareMapFileWrite("R::alpha.data");
    expect(f.getFileHandle).toHaveBeenCalledOnce();
    expect(f.getFileHandle).toHaveBeenCalledWith("alpha.data");
    await prepareMapFileCreate("R::", "alpha.cugc");
    expect(f.getFileHandle).toHaveBeenCalledOnce();
    expect(createWritable).not.toHaveBeenCalled();
    expect(getFile).not.toHaveBeenCalled();
    expect(pathsOf(f.root)).toEqual(before);
  });

  it.each(["required", "denied"] as const)("reports %s write permission during preparation before opening any file", async (mode) => {
    const f = fixture();
    vi.spyOn(f.handle, "queryPermission").mockResolvedValue("prompt");
    const request = vi.spyOn(f.handle, "requestPermission");
    const original = new DOMException("User activation is required", "SecurityError");
    if (mode === "required") request.mockRejectedValue(original);
    else request.mockResolvedValue("denied");
    const target = newDirectoryCugcSaveTarget("R::", "alpha.data");
    await expect(target.prepare!()).rejects.toMatchObject({
      code: mode === "required" ? "WRITE_PERMISSION_REQUIRED" : "WRITE_PERMISSION_DENIED",
      ...(mode === "required" ? { cause: original } : {}),
    });
    expect(f.getFileHandle).not.toHaveBeenCalled();
    expect(f.root.children!.has("alpha.cugc")).toBe(false);
    expect(target.createdSource()).toBeNull();
  });

  it("obtains permission during preparation so a later write needs no new gesture", async () => {
    const f = fixture();
    let gestureActive = true;
    let granted = false;
    vi.spyOn(f.handle, "queryPermission").mockImplementation(async (options) => options?.mode === "readwrite" && !granted ? "prompt" : "granted");
    const request = vi.spyOn(f.handle, "requestPermission").mockImplementation(async () => {
      if (!gestureActive) throw new DOMException("User activation is required", "SecurityError");
      granted = true;
      return "granted";
    });
    const target = newDirectoryCugcSaveTarget("R::", "alpha.data");
    await target.prepare!();
    expect(request).toHaveBeenCalledOnce();
    expect(f.getFileHandle).not.toHaveBeenCalled();
    expect(target.createdSource()).toBeNull();
    gestureActive = false;
    await target.write(projectBytes(1));
    expect(request).toHaveBeenCalledOnce();
    expect(target.createdSource()?.sourceId).toBe("R::alpha.cugc");
    expect([...(f.root.children!.get("alpha.cugc")!.bytes!)]).toEqual([...projectBytes(1)]);
  });

  it("reports an existing filename during preparation without changing either file", async () => {
    const f = fixture();
    const oldBytes = projectBytes(0);
    f.root.children!.set("alpha.cugc", fileEntry("alpha.cugc", oldBytes));
    const target = newDirectoryCugcSaveTarget("R::", "alpha.data");
    await expect(target.prepare!()).rejects.toMatchObject({ code: "NAME_TAKEN" });
    expect(f.getFileHandle).not.toHaveBeenCalled();
    expect(f.root.children!.get("alpha.cugc")!.bytes).toBe(oldBytes);
    expect(target.createdSource()).toBeNull();
  });

  it("rechecks a new filename when another file appears after successful preparation", async () => {
    const f = fixture();
    const target = newDirectoryCugcSaveTarget("R::", "alpha.data");
    await target.prepare!();
    const externalBytes = projectBytes(0);
    f.root.children!.set("alpha.cugc", fileEntry("alpha.cugc", externalBytes));
    await expect(target.write(projectBytes(1))).rejects.toMatchObject({ code: "NAME_TAKEN" });
    expect(f.getFileHandle).not.toHaveBeenCalled();
    expect(f.root.children!.get("alpha.cugc")!.bytes).toBe(externalBytes);
    expect(target.createdSource()).toBeNull();
  });

  it("rechecks permission if it is revoked after preparation", async () => {
    const f = fixture();
    const target = newDirectoryCugcSaveTarget("R::", "alpha.data");
    await target.prepare!();
    vi.spyOn(f.handle, "queryPermission").mockResolvedValue("denied");
    vi.spyOn(f.handle, "requestPermission").mockResolvedValue("denied");
    await expect(target.write(projectBytes(1))).rejects.toMatchObject({ code: "WRITE_PERMISSION_DENIED" });
    expect(f.getFileHandle).not.toHaveBeenCalled();
    expect(f.root.children!.has("alpha.cugc")).toBe(false);
  });

  it("checks a missing original file during preparation and again at write time", async () => {
    const f = fixture();
    await expect(prepareMapFileWrite("R::missing.cugc")).rejects.toMatchObject({ code: "DIRECTORY_CHANGED" });
    await prepareMapFileWrite("R::alpha.data");
    f.root.children!.delete("alpha.data");
    await expect(writeMapFile("R::alpha.data", projectBytes(1))).rejects.toMatchObject({ code: "DIRECTORY_CHANGED" });
    expect(f.root.children!.has("alpha.data")).toBe(false);
  });

  it("reports a colliding first-save filename without opening or changing the existing file", async () => {
    const f = fixture();
    const oldBytes = projectBytes(0);
    f.root.children!.set("alpha.cugc", fileEntry("alpha.cugc", oldBytes));
    await expect(f.save(newDirectoryCugcSaveTarget("R::", "alpha.data"))).rejects.toMatchObject({
      name: "SaveCoordinatorError", code: "SAVE_TARGET_EXISTS", stage: "write",
      cause: { name: "FileSystemSourceError", code: "NAME_TAKEN", message: "「alpha.cugc」已存在。" },
    });
    expect(f.getFileHandle).not.toHaveBeenCalled();
    expect(f.root.children!.get("alpha.cugc")!.bytes).toBe(oldBytes);
    expect(f.coordinator.dirty).toBe(true);
    expect(f.coordinator.lastSavedRevision).toBeNull();
  });

  it("retains a gesture-related permission cause through a readable import and the first save", async () => {
    const f = fixture();
    const original = new DOMException("User activation is required", "SecurityError");
    vi.spyOn(f.handle, "queryPermission").mockImplementation(async (options) => options?.mode === "readwrite" ? "prompt" : "granted");
    const request = vi.spyOn(f.handle, "requestPermission").mockRejectedValue(original);
    await expect(readMapFile("R::alpha.data")).resolves.toMatchObject({ name: "alpha" });
    f.getFileHandle.mockClear();
    const failure = await f.save(newDirectoryCugcSaveTarget("R::", "alpha.data")).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SaveCoordinatorError);
    expect(failure).toMatchObject({ code: "SAVE_PERMISSION_REQUIRED", stage: "write" });
    const adapterFailure = (failure as SaveCoordinatorError).cause as FileSystemSourceError;
    expect(adapterFailure).toBeInstanceOf(FileSystemSourceError);
    expect(adapterFailure.code).toBe("WRITE_PERMISSION_REQUIRED");
    expect(adapterFailure.cause).toBe(original);
    expect(request).toHaveBeenCalledTimes(2);
    expect(f.getFileHandle).not.toHaveBeenCalled();
    expect(f.root.children!.has("alpha.cugc")).toBe(false);
    expect(f.coordinator.dirty).toBe(true);
    expect(f.coordinator.lastSavedRevision).toBeNull();
  });

  it("reports denied write permission after a readable precondition without altering the old project", async () => {
    const f = fixture();
    const oldBytes = projectBytes(0);
    f.root.children!.set("alpha.cugc", fileEntry("alpha.cugc", oldBytes));
    vi.spyOn(f.handle, "queryPermission").mockImplementation(async (options) => options?.mode === "readwrite" ? "denied" : "granted");
    const request = vi.spyOn(f.handle, "requestPermission").mockResolvedValue("denied");
    const target = existingCugcSaveTarget("R::alpha.cugc");
    const fingerprint = await fingerprintSaveTarget(target, verify);
    f.getFileHandle.mockClear();
    await expect(f.save(target, fingerprint)).rejects.toMatchObject({
      code: "SAVE_PERMISSION_DENIED", stage: "write",
      cause: { name: "FileSystemSourceError", code: "WRITE_PERMISSION_DENIED" },
    });
    // The only file handle is the precondition read; write permission fails
    // before writeMapFile can open a handle for writing.
    expect(f.getFileHandle).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(f.root.children!.get("alpha.cugc")!.bytes).toBe(oldBytes);
    expect(f.coordinator.dirty).toBe(true);
    expect(f.coordinator.lastSavedRevision).toBeNull();
  });

  it.each([
    ["removed-root", "SAVE_TARGET_UNAVAILABLE", "DIRECTORY_NOT_FOUND"],
    ["missing-directory", "SAVE_TARGET_UNAVAILABLE", "DIRECTORY_CHANGED"],
    ["unsupported-browser", "SAVE_WRITE_UNSUPPORTED", "UNSUPPORTED"],
  ] as const)("classifies %s before any file creation", async (scenario, code, causeCode) => {
    const f = fixture();
    if (scenario === "removed-root") store.delete("R");
    if (scenario === "unsupported-browser") Reflect.deleteProperty(f.handle, "requestPermission");
    const target = newDirectoryCugcSaveTarget(scenario === "missing-directory" ? "R::missing" : "R::", "alpha.data");
    await expect(f.save(target)).rejects.toMatchObject({ code, stage: "write", cause: { code: causeCode } });
    expect(f.getFileHandle).not.toHaveBeenCalled();
    expect(f.root.children!.has("alpha.cugc")).toBe(false);
    expect(f.coordinator.dirty).toBe(true);
    expect(f.coordinator.lastSavedRevision).toBeNull();
  });
});

describe("save picker file types", () => {
  it.each([
    ["world.data", "UGC map", "application/x-calabiyau-ugc-map", ".data"],
    ["world.cugc", "CUGC project", "application/x-calabiyau-cugc-project", ".cugc"],
    ["bridge.ugcp", "UGCP Prefab package", "application/x-calabiyau-ugcp-prefab", ".ugcp"],
  ] as const)("offers only the intended file type for %s", async (suggestedName, description, mimeType, extension) => {
    let written = new Uint8Array(0);
    const handle = {
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => { written = Uint8Array.from(chunk); },
        close: async () => undefined,
      }),
    } as unknown as FileSystemFileHandle;
    const picker = vi.fn(async (_options?: SaveFilePickerOptions) => handle);
    const previous = window.showSaveFilePicker;
    Object.defineProperty(window, "showSaveFilePicker", { configurable: true, writable: true, value: picker });
    try {
      await expect(saveMapFile(Uint8Array.of(0x50, 0x4b), suggestedName)).resolves.toBe(true);
      expect(picker).toHaveBeenCalledOnce();
      expect(picker.mock.calls[0][0]).toEqual({
        suggestedName,
        types: [{
          description,
          accept: { [mimeType]: [extension] },
        }],
      });
      expect([...written]).toEqual([0x50, 0x4b]);
    } finally {
      Object.defineProperty(window, "showSaveFilePicker", { configurable: true, writable: true, value: previous });
    }
  });

  it.each(["write", "close"] as const)(
    "aborts the picker stream and preserves the original %s error",
    async (failureStage) => {
      const originalError = new Error(`${failureStage} failed`);
      const abort = vi.fn(async () => {
        throw new Error("abort failed");
      });
      const handle = {
        createWritable: async () => ({
          write: async () => {
            if (failureStage === "write") throw originalError;
          },
          close: async () => {
            if (failureStage === "close") throw originalError;
          },
          abort,
        }),
      } as unknown as FileSystemFileHandle;
      const picker = vi.fn(async () => handle);
      const previous = window.showSaveFilePicker;
      Object.defineProperty(window, "showSaveFilePicker", { configurable: true, writable: true, value: picker });
      try {
        await expect(saveMapFile(Uint8Array.of(1, 2, 3), "map.cugc")).rejects.toBe(originalError);
        expect(abort).toHaveBeenCalledOnce();
      } finally {
        Object.defineProperty(window, "showSaveFilePicker", { configurable: true, writable: true, value: previous });
      }
    },
  );
});
