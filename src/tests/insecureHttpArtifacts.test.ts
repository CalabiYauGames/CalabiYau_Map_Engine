import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("three/examples/jsm/loaders/GLTFLoader.js", () => ({
  GLTFLoader: class {
    async parseAsync() {
      return { scene: { traverse: () => undefined } };
    }
  },
}));

import { loadMeshLibrary, MESH_INDEX_URL } from "../api/loadMeshLibrary";
import { loadTextureLibrary, TEXTURE_INDEX_URL } from "../api/loadTextureLibrary";

/** SHA-256 of the four-byte payload below, calculated outside Web Crypto. */
const PAYLOAD_SHA256 = "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a";
const MESH_PAYLOAD_URL = "http://localhost:3000/artifacts/mesh-v1/assets.glb";
const TEXTURE_PAYLOAD_URL = "http://localhost:3000/artifacts/texture-v1/textures.bin";

function payloadBytes(): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(new ArrayBuffer(4));
  payload.set([1, 2, 3, 4]);
  return payload;
}

function meshIndex(sha256 = PAYLOAD_SHA256) {
  return {
    schemaVersion: 1,
    url: "mesh-v1/assets.glb",
    byteLength: 4,
    sha256,
    assetCount: 0,
    triangleCount: 0,
    assets: [],
    unresolved: [],
  };
}

function textureIndex(sha256 = PAYLOAD_SHA256) {
  return {
    schemaVersion: 4,
    url: "texture-v1/textures.bin",
    byteLength: 4,
    sha256,
    mipCap: 0,
    textureCount: 1,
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
    unresolved: [],
  };
}

/** Answer each artifact URL from memory; query strings pinning a digest are ignored. */
function stubFetch(routes: Record<string, Uint8Array<ArrayBuffer> | object>) {
  vi.stubGlobal("fetch", async (input: string | URL) => {
    const body = routes[String(input).split("?")[0]];
    if (body === undefined) return new Response("", { status: 404 });
    return body instanceof Uint8Array
      ? new Response(body, { status: 200 })
      : new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
  });
}

describe("非安全 HTTP 来源的产物校验", () => {
  beforeEach(() => {
    // jsdom has no WebGL. The one raw texture used here needs no GPU extension.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ["crypto.subtle 不可用", {}],
    ["crypto 整体不可用", undefined],
  ])("%s 时仍校验并加载模型库与贴图库", async (_label, insecureCrypto) => {
    const payload = payloadBytes();
    vi.stubGlobal("crypto", insecureCrypto);
    stubFetch({
      [MESH_INDEX_URL]: meshIndex(),
      [MESH_PAYLOAD_URL]: payload,
      [TEXTURE_INDEX_URL]: textureIndex(),
      [TEXTURE_PAYLOAD_URL]: payload,
    });

    const [meshes, textures] = await Promise.all([loadMeshLibrary(), loadTextureLibrary()]);

    expect(meshes.failure).toBeNull();
    expect(meshes.value?.triangleCount).toBe(0);
    expect(textures.failure).toBeNull();
    expect(textures.value?.byPath.has("/Game/T_Ramp.T_Ramp")).toBe(true);
  });

  it("没有 Web Crypto 时仍拒绝摘要不匹配的模型库与贴图库", async () => {
    const payload = payloadBytes();
    vi.stubGlobal("crypto", {});
    stubFetch({
      [MESH_INDEX_URL]: meshIndex("0".repeat(64)),
      [MESH_PAYLOAD_URL]: payload,
      [TEXTURE_INDEX_URL]: textureIndex("0".repeat(64)),
      [TEXTURE_PAYLOAD_URL]: payload,
    });

    const [meshes, textures] = await Promise.all([loadMeshLibrary(), loadTextureLibrary()]);

    expect(meshes.value).toBeNull();
    expect(meshes.failure?.kind).toBe("invalid");
    expect(meshes.failure?.detail).toContain("数据与索引不一致");
    expect(textures.value).toBeNull();
    expect(textures.failure?.kind).toBe("invalid");
    expect(textures.failure?.detail).toContain("数据与索引不一致");
  });
});
