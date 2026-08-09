import { describe, expect, it, vi } from "vitest";

// The FS provider resolves handles from IndexedDB, which does not exist off the
// browser; mock that layer so the enumeration/id/breadcrumb logic is testable.
const store = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../fs/idb", () => ({
  putRoot: async (root: { rootId: string }) => void store.set(root.rootId, root),
  getRoot: async (id: string) => store.get(id),
  listStoredRoots: async () => [...store.values()],
  deleteRoot: async (id: string) => void store.delete(id),
}));

import { listDirectory, listRoots, readMapFile } from "../fs/mapRoots";

type Entry = { kind: "file" | "directory"; name: string; bytes?: Uint8Array; children?: Map<string, Entry> };

function fileEntry(name: string, bytes: Uint8Array): Entry {
  return { kind: "file", name, bytes };
}

function makeHandle(entry: Entry): FileSystemDirectoryHandle | FileSystemFileHandle {
  if (entry.kind === "file") {
    return {
      kind: "file",
      name: entry.name,
      queryPermission: async () => "granted",
      getFile: async () => ({ size: entry.bytes!.length, lastModified: 0, arrayBuffer: async () => entry.bytes!.buffer }),
    } as unknown as FileSystemFileHandle;
  }
  const children = entry.children!;
  return {
    kind: "directory",
    name: entry.name,
    queryPermission: async () => "granted",
    requestPermission: async () => "granted",
    entries: async function* () {
      for (const [name, child] of children) yield [name, makeHandle(child)];
    },
    getDirectoryHandle: async (name: string) => {
      const child = children.get(name);
      if (!child || child.kind !== "directory") throw new Error("no dir");
      return makeHandle(child) as FileSystemDirectoryHandle;
    },
    getFileHandle: async (name: string) => {
      const child = children.get(name);
      if (!child || child.kind !== "file") throw new Error("no file");
      return makeHandle(child) as FileSystemFileHandle;
    },
  } as unknown as FileSystemDirectoryHandle;
}

function seedRoot(): void {
  const root: Entry = {
    kind: "directory",
    name: "Root",
    children: new Map<string, Entry>([
      ["alpha.data", fileEntry("alpha.data", new Uint8Array([1, 2, 3]))],
      ["notes.txt", fileEntry("notes.txt", new Uint8Array([0]))],
      ["sub", { kind: "directory", name: "sub", children: new Map([["beta.DATA", fileEntry("beta.DATA", new Uint8Array([9, 9]))]]) }],
    ]),
  };
  store.clear();
  store.set("R", { rootId: "R", name: "Root", handle: makeHandle(root), addedAt: 1, isDefault: true });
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
});
