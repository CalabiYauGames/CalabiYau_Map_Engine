import { describe, expect, it, vi } from "vitest";
import type { MapSource } from "../api/contracts";
import {
  MOBILE_MAP_FILE_MAX_BYTES,
  readMapFile,
  registerMobileMapFiles,
  releaseMobileMapFile,
  writeAllowed,
} from "../fs/mapRoots";
import { importMobileMapSourcesSequentially } from "../ui/mobileMapImport";
import { resolveMapFileAccessMode } from "../ui/mapFileAccessMode";
import { readableSourceId, writableSource, type WorkspaceMapOrigin } from "../ui/workspace/workspaceMaps";

function fakeFile(
  name: string,
  bytes: Uint8Array,
  options: { size?: () => number; lastModified?: number; read?: () => Promise<ArrayBuffer> } = {},
): File & { arrayBuffer: ReturnType<typeof vi.fn> } {
  const read = vi.fn(options.read ?? (async () => bytes.slice().buffer));
  return {
    name,
    get size() { return options.size?.() ?? bytes.byteLength; },
    lastModified: options.lastModified ?? Date.UTC(2026, 7, 24),
    arrayBuffer: read,
  } as unknown as File & { arrayBuffer: ReturnType<typeof vi.fn> };
}

describe("mobile map File sources", () => {
  it("accepts case-insensitive .data files, keeps same names distinct, and reads exact bytes", async () => {
    const first = fakeFile("arena.DATA", new Uint8Array([1, 2, 3]));
    const second = fakeFile("arena.data", new Uint8Array([7, 8]));
    const sources = registerMobileMapFiles([first, second]);

    expect(sources).toHaveLength(2);
    expect(sources[0].sourceId).not.toBe(sources[1].sourceId);
    expect(sources.map((source) => source.name)).toEqual(["arena.DATA", "arena.data"]);
    expect(new Uint8Array((await readMapFile(sources[0].sourceId)).bytes)).toEqual(new Uint8Array([1, 2, 3]));
    expect(new Uint8Array((await readMapFile(sources[1].sourceId)).bytes)).toEqual(new Uint8Array([7, 8]));
    expect(await writeAllowed(sources[0].sourceId)).toBe(false);

    for (const source of sources) releaseMobileMapFile(source.sourceId);
  });

  it("accepts CUGC authoring projects without treating UGCP exchange packages as projects", async () => {
    const project = fakeFile("castle.CUGC", new Uint8Array([0x50, 0x4b]));
    const [source] = registerMobileMapFiles([project]);
    expect(source.fileKind).toBe("cugc");
    expect((await readMapFile(source.sourceId)).name).toBe("castle");
    releaseMobileMapFile(source.sourceId);
    expect(() => registerMobileMapFiles([fakeFile("lamp.ugcp", new Uint8Array([1]))]))
      .toThrow(/\.cugc.*\.data/);
  });

  it("rejects a mixed invalid selection before reading or registering any file", async () => {
    const valid = fakeFile("valid.data", new Uint8Array([1]));
    const invalid = fakeFile("notes.txt", new Uint8Array([2]));
    expect(() => registerMobileMapFiles([valid, invalid])).toThrow(/\.cugc.*\.data/);
    expect(valid.arrayBuffer).not.toHaveBeenCalled();
    expect(invalid.arrayBuffer).not.toHaveBeenCalled();
  });

  it("rejects empty and oversized files before arrayBuffer is called", () => {
    const empty = fakeFile("empty.data", new Uint8Array(), { size: () => 0 });
    const huge = fakeFile("huge.data", new Uint8Array([1]), { size: () => MOBILE_MAP_FILE_MAX_BYTES + 1 });
    expect(() => registerMobileMapFiles([empty])).toThrow(/为空/);
    expect(() => registerMobileMapFiles([huge])).toThrow(/超过 512 MB/);
    expect(empty.arrayBuffer).not.toHaveBeenCalled();
    expect(huge.arrayBuffer).not.toHaveBeenCalled();
  });

  it("rechecks size immediately before reading and reports expired selections", async () => {
    let size = 1;
    const file = fakeFile("changing.data", new Uint8Array([1]), { size: () => size });
    const [source] = registerMobileMapFiles([file]);
    size = MOBILE_MAP_FILE_MAX_BYTES + 1;
    await expect(readMapFile(source.sourceId)).rejects.toThrow(/超过 512 MB/);
    expect(file.arrayBuffer).not.toHaveBeenCalled();
    releaseMobileMapFile(source.sourceId);
    await expect(readMapFile(source.sourceId)).rejects.toThrow(/当前页面会话有效/);
  });

  it("wraps browser read failures with the selected file name", async () => {
    const file = fakeFile("broken.data", new Uint8Array([1]), {
      read: async () => { throw new Error("provider failed"); },
    });
    const [source] = registerMobileMapFiles([file]);
    await expect(readMapFile(source.sourceId)).rejects.toThrow(/broken\.data.*provider failed/);
    releaseMobileMapFile(source.sourceId);
  });
});

describe("mobile multi-file scheduling", () => {
  function source(name: string): MapSource {
    return { sourceId: name, name, size: 1, modifiedAt: "2026-08-24T00:00:00.000Z" };
  }

  it("awaits each import in picker order and stops at the first failure", async () => {
    const events: string[] = [];
    let active = 0;
    let peak = 0;
    const completed = await importMobileMapSourcesSequentially(
      [source("one"), source("two"), source("three")],
      async (current) => {
        events.push(`start:${current.name}`);
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
        events.push(`end:${current.name}`);
        return current.name !== "two";
      },
    );

    expect(completed).toBe(1);
    expect(peak).toBe(1);
    expect(events).toEqual(["start:one", "end:one", "start:two", "end:two"]);
  });
});

describe("map file access policy", () => {
  it("uses picker fallback for touch or unsupported browsers without downgrading hybrid PCs", () => {
    expect(resolveMapFileAccessMode("touch", true)).toBe("picker");
    expect(resolveMapFileAccessMode("desktop", false)).toBe("picker");
    expect(resolveMapFileAccessMode("desktop", true)).toBe("directory");
  });

  it("keeps picker origins readable in-session and reserves overwrite binding for mounted CUGC projects", () => {
    const mobile: WorkspaceMapOrigin = { kind: "mobile", sourceId: "mobile-file:one", fileName: "one.data" };
    const native: WorkspaceMapOrigin = { kind: "source", sourceId: "R::one.data", relativePath: "one.data" };
    const project: WorkspaceMapOrigin = {
      kind: "source",
      sourceId: "R::one.cugc",
      relativePath: "one.cugc",
      fileKind: "cugc",
    };
    expect(readableSourceId(mobile)).toBe("mobile-file:one");
    expect(writableSource(mobile)).toBeNull();
    expect(readableSourceId(native)).toBe("R::one.data");
    expect(writableSource(native)).toBeNull();
    expect(writableSource(project)).toEqual({ sourceId: "R::one.cugc", relativePath: "one.cugc" });
  });
});
