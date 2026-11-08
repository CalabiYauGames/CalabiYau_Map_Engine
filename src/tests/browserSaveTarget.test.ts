import { describe, expect, it, vi } from "vitest";
import type { MapSource } from "../api/contracts";
import {
  cugcFileName,
  existingCugcSaveTarget,
  newDirectoryCugcSaveTarget,
  type BrowserSaveTargetDependencies,
} from "../project/browserSaveTarget";

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => { resolve = accept; });
  return { promise, resolve };
}

class FakeMapFiles {
  readonly files = new Map<string, Uint8Array<ArrayBuffer>>();
  readonly creates: Array<{ directoryId: string; fileName: string }> = [];
  readonly writes: string[] = [];
  createGate?: Promise<void>;

  readonly dependencies: BrowserSaveTargetDependencies = {
    readMapFile: async (sourceId) => {
      const bytes = this.files.get(sourceId);
      if (!bytes) throw new Error(`missing ${sourceId}`);
      return {
        bytes: Uint8Array.from(bytes).buffer,
        name: sourceId.replace(/^.*::/, "").replace(/\.cugc$/i, ""),
        relativePath: sourceId.replace(/^.*::/, ""),
      };
    },
    writeMapFile: async (sourceId, bytes) => {
      this.writes.push(sourceId);
      this.files.set(sourceId, Uint8Array.from(bytes));
    },
    createMapFile: async (directoryId, fileName, bytes) => {
      this.creates.push({ directoryId, fileName });
      await this.createGate;
      const sourceId = `${directoryId}/${fileName}`;
      if (this.files.has(sourceId)) throw new Error("name taken");
      this.files.set(sourceId, Uint8Array.from(bytes));
      return {
        sourceId,
        name: fileName,
        fileKind: "cugc",
        relativePath: fileName,
        directoryId,
        size: bytes.byteLength,
        modifiedAt: "2026-08-26T00:00:00.000Z",
      } satisfies MapSource;
    },
  };
}

describe("browser CUGC SaveTarget adapters", () => {
  it("prepares an existing source without reading or writing its contents", async () => {
    const fake = new FakeMapFiles();
    const prepareMapFileWrite = vi.fn(async () => undefined);
    const target = existingCugcSaveTarget("R::world.cugc", { ...fake.dependencies, prepareMapFileWrite });
    await target.prepare!();
    expect(prepareMapFileWrite).toHaveBeenCalledOnce();
    expect(prepareMapFileWrite).toHaveBeenCalledWith("R::world.cugc");
    expect(fake.files.size).toBe(0);
    expect(fake.creates).toEqual([]);
    expect(fake.writes).toEqual([]);
  });

  it("prepares a new filename and then the created source on later saves", async () => {
    const fake = new FakeMapFiles();
    const prepareMapFileCreate = vi.fn(async () => undefined);
    const prepareMapFileWrite = vi.fn(async () => undefined);
    const target = newDirectoryCugcSaveTarget("R::folder", "world.data", {
      ...fake.dependencies, prepareMapFileCreate, prepareMapFileWrite,
    });
    await target.prepare!();
    expect(prepareMapFileCreate).toHaveBeenCalledOnce();
    expect(prepareMapFileCreate).toHaveBeenCalledWith("R::folder", "world.cugc");
    expect(prepareMapFileWrite).not.toHaveBeenCalled();
    expect(fake.creates).toEqual([]);
    expect(target.createdSource()).toBeNull();

    await target.write(Uint8Array.of(1, 2));
    await target.prepare!();
    expect(prepareMapFileCreate).toHaveBeenCalledOnce();
    expect(prepareMapFileWrite).toHaveBeenCalledOnce();
    expect(prepareMapFileWrite).toHaveBeenCalledWith("R::folder/world.cugc");
    expect(fake.creates).toHaveLength(1);
    expect(fake.writes).toEqual([]);
  });

  it("does not access real filesystem preparation when injected dependencies omit it", async () => {
    const fake = new FakeMapFiles();
    await expect(existingCugcSaveTarget("R::world.cugc", fake.dependencies).prepare!()).resolves.toBeUndefined();
    await expect(newDirectoryCugcSaveTarget("R::", "world", fake.dependencies).prepare!()).resolves.toBeUndefined();
    expect(fake.files.size).toBe(0);
    expect(fake.creates).toEqual([]);
    expect(fake.writes).toEqual([]);
  });

  it("adapts an existing sourceId with stable identity and copied reads/writes", async () => {
    const fake = new FakeMapFiles();
    const sourceId = "R::projects/world.cugc";
    fake.files.set(sourceId, Uint8Array.of(1, 2, 3));
    const target = existingCugcSaveTarget(sourceId, fake.dependencies);
    const identity = target.identity;
    const first = await target.read();
    expect(first).toMatchObject({ identity, lastModifiedHint: null });
    first!.bytes[0] = 99;
    expect([...(await target.read())!.bytes]).toEqual([1, 2, 3]);

    const next = Uint8Array.of(7, 8);
    await target.write(next);
    next.fill(0);
    expect([...fake.files.get(sourceId)!]).toEqual([7, 8]);
    expect(target.identity).toBe(identity);
    expect(target.kind).toBe("main");
    expect(() => existingCugcSaveTarget("R::world.data", fake.dependencies)).toThrow(/\.cugc sourceId/);
  });

  it("creates a directory placeholder once, then reads and overwrites its returned source", async () => {
    const fake = new FakeMapFiles();
    const target = newDirectoryCugcSaveTarget("R::folder", "world.data", fake.dependencies);
    const identity = target.identity;
    expect(target.fileName).toBe("world.cugc");
    await expect(target.read()).resolves.toBeNull();
    expect(target.createdSource()).toBeNull();

    await target.write(Uint8Array.of(1, 2));
    expect(fake.creates).toEqual([{ directoryId: "R::folder", fileName: "world.cugc" }]);
    expect(target.createdSource()).toMatchObject({
      sourceId: "R::folder/world.cugc",
      name: "world.cugc",
    });
    expect((await target.read())?.identity).toBe(identity);
    expect([...(await target.read())!.bytes]).toEqual([1, 2]);

    await target.write(Uint8Array.of(3, 4, 5));
    expect(fake.creates).toHaveLength(1);
    expect(fake.writes).toEqual(["R::folder/world.cugc"]);
    expect([...(await target.read())!.bytes]).toEqual([3, 4, 5]);
    expect(target.identity).toBe(identity);
    expect(target.createdSource()).not.toBe(target.createdSource());
  });

  it("uses the same logical identity before first creation and after reopening the created source", async () => {
    const fake = new FakeMapFiles();
    const creating = newDirectoryCugcSaveTarget("R::folder", "world", fake.dependencies);
    await creating.write(Uint8Array.of(1));
    const created = creating.createdSource();
    expect(created).not.toBeNull();

    const reopened = existingCugcSaveTarget(created!.sourceId, fake.dependencies);
    expect(reopened.identity).toBe(creating.identity);
  });

  it("serializes concurrent placeholder writes so only one create is attempted", async () => {
    const fake = new FakeMapFiles();
    const gate = deferred();
    fake.createGate = gate.promise;
    const target = newDirectoryCugcSaveTarget("R::", "new", fake.dependencies);
    const first = target.write(Uint8Array.of(1));
    const second = target.write(Uint8Array.of(2));
    await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    expect(fake.creates).toHaveLength(1);
    await expect(target.read()).resolves.toBeNull();
    gate.resolve();
    await Promise.all([first, second]);
    expect(fake.creates).toHaveLength(1);
    expect(fake.writes).toEqual(["R::/new.cugc"]);
    expect([...(await target.read())!.bytes]).toEqual([2]);
  });

  it("normalizes only safe leaf names", () => {
    expect(cugcFileName(" project ")).toBe("project.cugc");
    expect(cugcFileName("project.CUGC")).toBe("project.cugc");
    expect(cugcFileName("project.data")).toBe("project.cugc");
    for (const invalid of ["", ".", "..", ".cugc", "folder/project", "folder\\project", "bad\0name"]) {
      expect(() => cugcFileName(invalid)).toThrow(TypeError);
    }
  });
});
