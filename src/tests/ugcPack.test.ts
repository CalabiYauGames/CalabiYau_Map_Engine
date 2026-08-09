// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { assembleKey } from "../generated/packKey";

const here = dirname(fileURLToPath(import.meta.url));
const TEST_MAPS = resolve(here, "../../../../Test_Maps");
const PACK = resolve(here, "../generated/ugc.pack");

async function loadPack(): Promise<{ compile: (b: Uint8Array, n: string) => Promise<any> }> {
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
});
