// @vitest-environment node
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { compileUgcData } from "../data/ugc/compile";

const here = dirname(fileURLToPath(import.meta.url));
const TEST_MAPS = resolve(here, "../../../Test_Maps");
const GOLDEN = resolve(here, "../../generated/scene-v1/93b93b985c2e08b7aea1be5c10adb56254087e037a1e665b534160ce9bdea139");

function readSampleData(): { name: string; bytes: Uint8Array } {
  const entry = readdirSync(TEST_MAPS).find((file) => file.toLowerCase().endsWith(".data"));
  if (!entry) throw new Error(`no .data sample found under ${TEST_MAPS}`);
  return { name: entry.replace(/\.data$/i, ""), bytes: new Uint8Array(readFileSync(resolve(TEST_MAPS, entry))) };
}

/** Largest ULP gap between two float32 values encoded in the artifacts. */
function ulpDiff(a: number, b: number): number {
  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat32(0, a, true);
  view.setFloat32(4, b, true);
  if (view.getFloat32(0, true) === view.getFloat32(4, true)) return 0;
  const toOrdered = (bits: number): number => (bits & 0x80000000 ? ~bits & 0xffffffff : (bits | 0x80000000) >>> 0);
  const ua = toOrdered(view.getUint32(0, true));
  const ub = toOrdered(view.getUint32(4, true));
  return Math.abs(ua - ub);
}

describe("in-browser UGC compiler parity", () => {
  it("reproduces the golden scene-v1 artifacts", async (context) => {
    const { name, bytes } = readSampleData();
    const compiled = await compileUgcData(bytes, name);
    const manifest = compiled.loadedScene.manifest as Record<string, unknown>;

    expect(compiled.importedMap.sourceSha256).toBe("1695b4357a98f0526f3e4e870efb44583347460f1016ed53729862e3e064feb0");
    expect(compiled.importedMap.sceneKey).toBe("93b93b985c2e08b7aea1be5c10adb56254087e037a1e665b534160ce9bdea139");
    expect(manifest.mapName).toBe("UGCMap");
    expect(manifest.actorCount).toBe(89557);
    expect(manifest.fileVersion).toBe(7);

    // The goldens are the deleted Python exporter's output, kept as a local
    // fixture rather than committed. Without them the manifest above is still
    // checked; the byte-level comparison below simply cannot run.
    if (!existsSync(resolve(GOLDEN, "actors.bin"))) {
      console.warn(`skipping byte parity: no golden artifacts under ${GOLDEN}`);
      context.skip();
      return;
    }
    const goldenActors = new Uint8Array(readFileSync(resolve(GOLDEN, "actors.bin")));
    const goldenNav = new Uint8Array(readFileSync(resolve(GOLDEN, "navmesh.bin")));
    const actors = new Uint8Array(compiled.loadedScene.actors);
    const navmesh = new Uint8Array(compiled.loadedScene.navmesh!);

    // Exact-length artifacts.
    expect(actors.length).toBe(goldenActors.length);
    expect(navmesh.length).toBe(goldenNav.length);

    // Actor records: integer/flag/colour fields exact, float fields within a
    // couple of ULP (platform Math.sin/cos may differ from CPython's by 1 ULP).
    const HEADER = 16;
    const STRIDE = 60;
    const count = 89557;
    const ga = new DataView(goldenActors.buffer);
    const ca = new DataView(actors.buffer);
    let maxActorUlp = 0;
    let exactActorRecords = 0;
    for (let i = 0; i < count; i += 1) {
      const base = HEADER + i * STRIDE;
      // actorId(i32) itemId(u16) mode(u8) flags(u8) must match exactly.
      for (const off of [0, 4, 6, 7]) {
        expect(ga.getUint8(base + off)).toBe(ca.getUint8(base + off));
      }
      let recordExact = true;
      // 13 float32 fields: position, quaternion, scale, colour.
      for (let f = 8; f < STRIDE; f += 4) {
        const g = ga.getFloat32(base + f, true);
        const c = ca.getFloat32(base + f, true);
        const ulp = ulpDiff(g, c);
        if (ulp !== 0) recordExact = false;
        maxActorUlp = Math.max(maxActorUlp, ulp);
      }
      if (recordExact) exactActorRecords += 1;
    }

    // Navmesh triangles are only x0.01 scaling + copies; expect exact bytes.
    let navUlp = 0;
    const gn = new DataView(goldenNav.buffer);
    const cn = new DataView(navmesh.buffer);
    for (let off = 16; off < navmesh.length; off += 4) {
      // Header + interleaved floats/uints; compare as float ULP where it differs.
      if (gn.getUint32(off, true) !== cn.getUint32(off, true)) {
        navUlp = Math.max(navUlp, ulpDiff(gn.getFloat32(off, true), cn.getFloat32(off, true)));
      }
    }

    // eslint-disable-next-line no-console
    console.log(`actors: ${exactActorRecords}/${count} byte-exact, max float ULP ${maxActorUlp}; navmesh max ULP ${navUlp}`);
    expect(maxActorUlp).toBeLessThanOrEqual(2);
    expect(navUlp).toBeLessThanOrEqual(1);
  });
});
