// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assembleKey } from "../generated/packKey";

const here = dirname(fileURLToPath(import.meta.url));
const TEST_MAPS = resolve(here, "../../../Test_Maps");
const PACK = resolve(here, "../generated/ugc.pack");

async function loadPack(): Promise<{
  compile: (b: Uint8Array, n: string) => Promise<any>;
  build: (request: any) => Promise<any>;
}> {
  const pack = new Uint8Array(readFileSync(PACK));
  const iv = pack.subarray(0, 12);
  const ciphertext = pack.subarray(12);
  const key = await crypto.subtle.importKey("raw", assembleKey(), "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext));
  const text = new TextDecoder().decode(plain);
  const url = `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
  const module = await import(/* @vite-ignore */ url);
  return module.default;
}

describe("protected parser pack", () => {
  it("decrypts, executes, and compiles identically to the source", async () => {
    const entry = readdirSync(TEST_MAPS).find((file) => file.toLowerCase().endsWith(".data"));
    if (!entry) throw new Error(`no .data sample found under ${TEST_MAPS}`);
    const bytes = new Uint8Array(readFileSync(resolve(TEST_MAPS, entry)));

    const pack = await loadPack();
    const compiled = await pack.compile(bytes, entry.replace(/\.data$/i, ""));

    expect(compiled.importedMap.sceneKey).toBe("93b93b985c2e08b7aea1be5c10adb56254087e037a1e665b534160ce9bdea139");
    expect((compiled.loadedScene.manifest as Record<string, unknown>).actorCount).toBe(89557);
    expect(new Uint8Array(compiled.loadedScene.actors).length).toBe(5373436);
  });

  /**
   * The writer has to survive obfuscation too.
   *
   * String-array encoding and object-key transforms rewrite exactly the kind of
   * code the serializer is, so "it works from source" is not evidence that the
   * shipped pack writes a valid file. Round-tripping through the pack's own
   * reader is.
   */
  it("writes a map the same pack reads back", async () => {
    const pack = await loadPack();
    const written = await pack.build({
      target: "blank",
      batch: {
        kind: "blocks",
        cells: Uint16Array.of(3, 4, 5, 6, 7, 8),
        colors: Uint8Array.of(255, 128, 0, 10, 20, 30),
        itemIds: Uint16Array.of(1, 121),
        rotation: 0,
      },
      options: { mapSize: 2 },
    });
    expect(written.actorCount).toBe(2);

    const compiled = await pack.compile(written.bytes, "generated");
    const manifest = compiled.loadedScene.manifest as Record<string, any>;
    expect(manifest.actorCount).toBe(2);
    expect(manifest.mapSize).toBe(2);
    expect(manifest.fileVersion).toBe(7);
    // Cell (3, 4, 5) -> UE (350, 450, 500) cm -> three.js (-3.5, 5, -4.5) m.
    expect(manifest.bounds.actorOrigins.min).toEqual([-6.5, 5, -7.5]);
    expect(manifest.bounds.actorOrigins.max).toEqual([-3.5, 8, -4.5]);
  });

  /**
   * The scaled-plate path through the obfuscator as well.
   *
   * Mode 2 records are written by a different branch than mode 1, and the
   * float-heavy `DataView` calls are exactly what `transformObjectKeys` and the
   * string-array pass rewrite, so passing from source proves nothing about the
   * pack that ships.
   */
  it("writes freely scaled plates the same pack reads back", async () => {
    const pack = await loadPack();
    const written = await pack.build({
      target: "blank",
      batch: {
        kind: "plates",
        // Two tiles half a metre apart, which no compact transform can express.
        positions: Float32Array.of(25, 12.5, 25, 75, 12.5, 25),
        colors: Uint8Array.of(255, 255, 255, 0, 0, 0),
        itemIds: Uint16Array.of(7, 7),
        scale: [1, 0.5, 0.5],
        rotation: [0, 90, 0],
      },
      options: { mapSize: 2 },
    });
    expect(written.actorCount).toBe(2);

    const compiled = await pack.compile(written.bytes, "generated");
    const manifest = compiled.loadedScene.manifest as Record<string, any>;
    expect(manifest.actorCount).toBe(2);
    // UE (25, 12.5, 25) cm -> three.js (-0.25, 0.25, -0.125) m, and the second
    // tile 50 cm further along X.
    expect(manifest.bounds.actorOrigins.min).toEqual([-0.75, 0.25, -0.125]);
    expect(manifest.bounds.actorOrigins.max).toEqual([-0.25, 0.25, -0.125]);
  });
});
