// 中文：加载 texture-v1 烘焙漫反射贴图库，并核对索引与载荷。
import { type Texture } from "three";
import { requestBuffer, requestJson } from "./client";
import type { GpuPreference } from "../scene/gpuSupport";
import { averageOf, outOfRange, switchSafeFormats, textureFrom } from "./compressedTexture";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
import type { TextureLibraryIndex } from "./contracts";
import { sha256Hex } from "./sha256";

export const TEXTURE_INDEX_URL = "/artifacts/texture-v1/index.json";
const ARTIFACT_BASE = "/artifacts/";

// 中文：路径到纹理及平均色的集合，并记录当前设备不支持的格式。
export interface TextureLibrary {
  /** Diffuse object path to its ready-to-bind texture. */
  byPath: Map<string, Texture>;
  /**
   * Object path to the texture's own average colour, 0-255 per channel.
   *
   * Read straight out of the index rather than off the GPU, which is what lets
   * it survive a format this browser cannot sample: a block's base colour is
   * wanted by the paint solver, which has no renderer and runs before any
   * scene exists. Paths whose texture ships no average are simply absent.
   */
  averageByPath: Map<string, [number, number, number]>;
  /** Linear alpha averages, independent of RGB texture color space. */
  averageAlphaByPath?: Map<string, number>;
  /** Formats not shared by every selectable GPU policy. */
  unsupportedFormats: string[];
}

/**
 * Load the baked diffuse textures.
 *
 * Like the rest of the extracted game data this is optional: without it every
 * surface keeps its paint colour on white, which is what the viewer showed
 * before textures existed.
 */
// 中文：加载纹理库；缺失时表面保持白底加玩家颜色。
export async function loadTextureLibrary(
  signal?: AbortSignal,
  gpuPreference: GpuPreference = "high-performance",
): Promise<ArtifactResult<TextureLibrary>> {
  try {
    const index = await requestJson<TextureLibraryIndex>(TEXTURE_INDEX_URL, REVALIDATE, signal);
    if (index?.schemaVersion !== 4) return invalid(versionMismatch("贴图库", index, 4, "textures"));
    if (!Array.isArray(index.textures) || !index.url) {
      return invalid("贴图库索引缺少 textures 或 url 字段，请重新运行 python -m tools.map_baker textures");
    }

    const url = new URL(index.url, new URL(ARTIFACT_BASE, window.location.href));
    // Pin the payload to this exact index. Both files are rewritten by every
    // bake, and a page that revalidated the index but reused a cached payload
    // would fail the digest below with nothing to show for it. Keying the
    // request on the digest puts that stale pair out of reach instead.
    url.search = `v=${index.sha256.slice(0, 16)}`;
    const payload = await (await requestBuffer(url.toString(), signal)).arrayBuffer();
    if (payload.byteLength !== index.byteLength || (await sha256Hex(payload)) !== index.sha256.toLowerCase()) {
      return invalid("贴图库数据与索引不一致，请重新运行 tools.map_baker textures");
    }
    for (const entry of index.textures) {
      const mismatched = outOfRange(entry, payload.byteLength);
      if (mismatched) return invalid(`贴图库索引中 ${mismatched} 的分级范围超出数据长度`);
    }

    const available = switchSafeFormats(gpuPreference);
    const byPath = new Map<string, Texture>();
    const averageByPath = new Map<string, [number, number, number]>();
    const averageAlphaByPath = new Map<string, number>();
    const unsupported = new Set<string>();
    for (const entry of index.textures) {
      // Before the upload, and independent of it: a base colour is data the
      // solver reads, so an unsampleable format still gives up its average.
      const average = averageOf(entry);
      if (average) averageByPath.set(entry.path, average);
      if (Array.isArray(entry.average) && Number.isFinite(entry.average[3])) {
        averageAlphaByPath.set(entry.path, Math.max(0, Math.min(1, entry.average[3] / 255)));
      }
      const texture = textureFrom(entry, payload, available);
      if (!texture) {
        unsupported.add(entry.pixelFormat);
        continue;
      }
      byPath.set(entry.path, texture);
    }
    return loaded({ byPath, averageByPath, averageAlphaByPath, unsupportedFormats: [...unsupported] });
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "贴图库");
  }
}
