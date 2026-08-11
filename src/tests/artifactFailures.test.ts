import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoColorSpace, SRGBColorSpace } from "three";
import { loadIconLibrary, ICON_INDEX_URL } from "../api/loadIconLibrary";
import { loadItemCatalog } from "../api/loadItemCatalog";
import { loadTextureLibrary, TEXTURE_INDEX_URL } from "../api/loadTextureLibrary";

/**
 * A published artifact that the viewer cannot use is not the same fault as one
 * that was never baked, and the viewer used to report both as the second: it
 * told a user whose `generated/` was right there on disk to go and run the
 * baker. These lock the two apart.
 */

/** One index entry's worth of raw BGRA, small enough to write by hand. */
function rawIndex(payloadLength: number, digest: string) {
  return {
    schemaVersion: 4,
    url: "texture-v1/textures.bin",
    byteLength: payloadLength,
    sha256: digest,
    textures: [{
      path: "/Game/T_Ramp.T_Ramp",
      role: "diffuse",
      name: "T_Ramp",
      pixelFormat: "PF_B8G8R8A8",
      width: 1,
      height: 1,
      average: [111, 111, 107, 255],
      mips: [{ width: 1, height: 1, byteOffset: 0, byteLength: 4 }],
    }],
  };
}

/** Four bytes of payload, on a plain ArrayBuffer so it is a valid body. */
function payloadBytes(): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(new ArrayBuffer(4));
  payload.set([1, 2, 3, 4]);
  return payload;
}

async function digestOf(payload: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", payload);
  return Array.from(new Uint8Array(digest), (part) => part.toString(16).padStart(2, "0")).join("");
}

/** Answer each URL from a table; anything absent from it 404s. */
function stubFetch(routes: Record<string, Uint8Array<ArrayBuffer> | object>) {
  const calls: { url: string; cache?: RequestCache }[] = [];
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, cache: init?.cache });
    const body = routes[url.split("?")[0]];
    if (body === undefined) return new Response("", { status: 404 });
    return body instanceof Uint8Array
      ? new Response(body, { status: 200 })
      : new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  return calls;
}

const PAYLOAD_URL = "http://localhost:3000/artifacts/texture-v1/textures.bin";

describe("baked library failures", () => {
  // jsdom has no WebGL, which is also the honest model here: the capability
  // probe finds nothing, so only the uncompressed entries decode -- and none of
  // these cases turn on which compressed formats a GPU would accept.
  beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null); });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reports an unpublished library as absent, which is the baker's job to fix", async () => {
    stubFetch({});
    const result = await loadTextureLibrary();
    expect(result.value).toBeNull();
    expect(result.failure?.kind).toBe("absent");
  });

  it("reports a payload that fails its digest as invalid, not as unbaked", async () => {
    const payload = payloadBytes();
    stubFetch({
      [TEXTURE_INDEX_URL]: rawIndex(4, "0".repeat(64)),
      [PAYLOAD_URL]: payload,
    });
    const result = await loadTextureLibrary();
    expect(result.value).toBeNull();
    expect(result.failure?.kind).toBe("invalid");
    expect(result.failure?.detail).toContain("与索引不一致");
  });

  it("names the version that actually arrived, so a cached index is recognisable", async () => {
    stubFetch({ [TEXTURE_INDEX_URL]: { ...rawIndex(4, "0".repeat(64)), schemaVersion: 1 } });
    const result = await loadTextureLibrary();
    expect(result.failure?.kind).toBe("invalid");
    expect(result.failure?.detail).toContain("索引版本为 1");
    expect(result.failure?.detail).toContain("schemaVersion 4");
    // Re-baking does not evict a browser cache, so the notice has to say so.
    expect(result.failure?.detail).toContain("Ctrl+F5");
  });

  it("revalidates the index rather than trusting a heuristically cached copy", async () => {
    const calls = stubFetch({ [TEXTURE_INDEX_URL]: rawIndex(4, "0".repeat(64)) });
    await loadTextureLibrary();
    expect(calls.find((call) => call.url === TEXTURE_INDEX_URL)?.cache).toBe("no-cache");
  });

  it("rejects an index whose mips point past the payload instead of throwing", async () => {
    const payload = payloadBytes();
    const index = rawIndex(4, await digestOf(payload));
    index.textures[0].mips[0].byteOffset = 4;
    stubFetch({ [TEXTURE_INDEX_URL]: index, [PAYLOAD_URL]: payload });
    const result = await loadTextureLibrary();
    expect(result.failure?.kind).toBe("invalid");
    expect(result.failure?.detail).toContain("T_Ramp");
  });

  it("pins the payload request to the index's digest so a stale pair is unreachable", async () => {
    const payload = payloadBytes();
    const digest = await digestOf(payload);
    const calls = stubFetch({ [TEXTURE_INDEX_URL]: rawIndex(4, digest), [PAYLOAD_URL]: payload });
    const result = await loadTextureLibrary();
    expect(result.failure).toBeNull();
    expect(calls.map((call) => call.url)).toContain(`${PAYLOAD_URL}?v=${digest.slice(0, 16)}`);
  });

  it("decodes an opacity mask as colour and a packed map as measurement", async () => {
    // The game leaves `SRGB` at its default on every mask, so Unreal linearises
    // one on the way in; reading it any other way reshapes the falloff that is
    // the whole point of it. A packed ORM is not a picture and must not be
    // bent the same way.
    const payload = payloadBytes();
    const index = rawIndex(4, await digestOf(payload));
    index.textures = [
      { ...index.textures[0], path: "/Game/T_Mask.T_Mask", role: "mask", name: "T_Mask" },
      { ...index.textures[0], path: "/Game/T_ORM.T_ORM", role: "orm", name: "T_ORM" },
    ];
    stubFetch({ [TEXTURE_INDEX_URL]: index, [PAYLOAD_URL]: payload });
    const result = await loadTextureLibrary();
    expect(result.failure).toBeNull();
    expect(result.value?.byPath.get("/Game/T_Mask.T_Mask")?.colorSpace).toBe(SRGBColorSpace);
    expect(result.value?.byPath.get("/Game/T_ORM.T_ORM")?.colorSpace).toBe(NoColorSpace);
  });

  it("keeps a texture's average colour even where the format cannot be sampled", async () => {
    // The base colour a paint solver multiplies is data, not a texture: it has
    // to survive a browser with no BC7, and jsdom is exactly that browser.
    const payload = payloadBytes();
    const index = rawIndex(4, await digestOf(payload));
    index.textures = [{ ...index.textures[0], path: "/Game/T_Block.T_Block", pixelFormat: "PF_BC7" }];
    stubFetch({ [TEXTURE_INDEX_URL]: index, [PAYLOAD_URL]: payload });
    const result = await loadTextureLibrary();
    expect(result.value?.byPath.has("/Game/T_Block.T_Block")).toBe(false);
    expect(result.value?.averageByPath.get("/Game/T_Block.T_Block")).toEqual([111, 111, 107]);
  });

  it("drops an average the baker could not compute rather than reading it as black", async () => {
    const payload = payloadBytes();
    const index = rawIndex(4, await digestOf(payload));
    index.textures = [{ ...index.textures[0], average: null as unknown as [number, number, number, number] }];
    stubFetch({ [TEXTURE_INDEX_URL]: index, [PAYLOAD_URL]: payload });
    const result = await loadTextureLibrary();
    expect(result.failure).toBeNull();
    expect(result.value?.averageByPath.size).toBe(0);
  });

  it("carries the same distinction on the JSON-only libraries", async () => {
    stubFetch({});
    expect((await loadItemCatalog()).failure?.kind).toBe("absent");
    expect((await loadIconLibrary()).failure?.kind).toBe("absent");
    vi.unstubAllGlobals();
    stubFetch({ "/artifacts/items-v1.json": { schemaVersion: 99, items: [] } });
    expect((await loadItemCatalog()).failure?.kind).toBe("invalid");
  });

  it("turns the icon index into the URLs an img tag can name", async () => {
    // The index says where each icon is relative to the artifact root, which
    // is not where the index itself lives -- resolving it against the index's
    // own folder would look for icon-v1/icon-v1/1.png.
    stubFetch({
      [ICON_INDEX_URL]: {
        schemaVersion: 1,
        sizeCap: 128,
        icons: [{ id: 1, url: "icon-v1/1.png", width: 100, height: 100, byteLength: 8 }],
      },
    });
    const result = await loadIconLibrary();
    expect(result.failure).toBeNull();
    expect(result.value?.urlById.get(1)).toBe("/artifacts/icon-v1/1.png");
    expect(result.value?.urlById.get(2)).toBeUndefined();
  });
});
