// 中文：按需加载 environment-v1 烘焙库（天空/地面预设与贴图）。
import { ClampToEdgeWrapping, type Texture } from "three";
import { requestBuffer, requestJson } from "./client";
import type { GpuPreference } from "../scene/gpuSupport";
import { averageOf, facesOf, outOfRange, switchSafeFormats, textureFrom } from "./compressedTexture";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
import type { EnvironmentGroundPreset, EnvironmentLibraryIndex, EnvironmentSkyPreset } from "./contracts";
import { sha256Hex } from "./sha256";

export const ENVIRONMENT_INDEX_URL = "/artifacts/environment-v1/index.json";
const ARTIFACT_BASE = "/artifacts/";
const SCHEMA_VERSION = 3;

/**
 * The sky and ground the game draws around a map, ready for the viewport.
 *
 * Loaded on demand rather than at boot: it is four megabytes that only the two
 * preview switches in 地图设置 ever ask for, and a viewer that never turns them
 * on should not pay for them.
 */
// 中文：环境预设与预上传纹理的集合，按索引与路径建立查找表。
export interface EnvironmentLibrary {
  /** `skyLevelNameIndex` to its preset. */
  skies: Map<number, EnvironmentSkyPreset>;
  /** `groundNameIndex` to its preset. */
  grounds: Map<number, EnvironmentGroundPreset>;
  /** Texture object path to its ready-to-bind texture. */
  byPath: Map<string, Texture>;
  /**
   * Object path to the texture's own average colour, 0-255 per channel.
   *
   * What the preview falls back to when a browser cannot sample the cooked
   * format: a flat ground in the right colour reads as ground, where an
   * untextured white plane reads as a bug.
   */
  averageByPath: Map<string, [number, number, number]>;
  /**
   * The sky lights' HDR probes, by object path.
   *
   * Kept apart from `byPath` because a cube is not interchangeable with a plane
   * at any binding site: it is the input to a radiance map rather than
   * something a material samples, and a `CompressedCubeTexture` handed to a
   * `map` slot uploads as nothing at all.
   */
  cubesByPath: Map<string, Texture>;
  /** Formats not shared by every selectable GPU policy. */
  unsupportedFormats: string[];
}

/** Whether an index entry is shaped the way this build reads presets. */
// 中文：校验索引是否具备本版本所需的字段。
function hasPresets(index: EnvironmentLibraryIndex | null): boolean {
  return Boolean(index && Array.isArray(index.skies) && Array.isArray(index.grounds) && Array.isArray(index.textures) && index.url);
}

/**
 * Load the baked sky and ground presets.
 *
 * The panoramas are clamped vertically here rather than where they are drawn,
 * because it is a property of how the game authored them: each spends its whole
 * height on the sky above the horizon, so the dome addresses it past its bottom
 * edge for everything below and relies on the clamp to hold the horizon row
 * there. Wrapping instead would fold the zenith back under the map.
 */
// 中文：加载并校验环境库，版本或校验和不符时返回具体原因。
export async function loadEnvironmentLibrary(
  signal?: AbortSignal,
  gpuPreference: GpuPreference = "high-performance",
): Promise<ArtifactResult<EnvironmentLibrary>> {
  try {
    const index = await requestJson<EnvironmentLibraryIndex>(ENVIRONMENT_INDEX_URL, REVALIDATE, signal);
    if (index?.schemaVersion !== SCHEMA_VERSION) {
      return invalid(versionMismatch("环境库", index, SCHEMA_VERSION, "environment"));
    }
    if (!hasPresets(index)) {
      return invalid("环境库索引缺少 skies、grounds 或 url 字段，请重新运行 python -m tools.map_baker environment");
    }

    const url = new URL(index.url, new URL(ARTIFACT_BASE, window.location.href));
    // Pinned to this exact index, as the other libraries are: both files are
    // rewritten by every bake, and a revalidated index paired with a cached
    // payload fails the digest below with nothing to show for it.
    url.search = `v=${index.sha256.slice(0, 16)}`;
    const payload = await (await requestBuffer(url.toString(), signal)).arrayBuffer();
    if (payload.byteLength !== index.byteLength || (await sha256Hex(payload)) !== index.sha256.toLowerCase()) {
      return invalid("环境库数据与索引不一致，请重新运行 tools.map_baker environment");
    }
    for (const entry of index.textures) {
      const mismatched = outOfRange(entry, payload.byteLength);
      if (mismatched) return invalid(`环境库索引中 ${mismatched} 的分级范围超出数据长度`);
    }

    const panoramas = new Set(index.skies.map((sky) => sky.panorama));
    const available = switchSafeFormats(gpuPreference);
    const byPath = new Map<string, Texture>();
    const cubesByPath = new Map<string, Texture>();
    const averageByPath = new Map<string, [number, number, number]>();
    const unsupported = new Set<string>();
    for (const entry of index.textures) {
      const average = averageOf(entry);
      if (average) averageByPath.set(entry.path, average);
      const texture = textureFrom(entry, payload, available);
      if (!texture) {
        unsupported.add(entry.pixelFormat);
        continue;
      }
      if (facesOf(entry) > 1) {
        cubesByPath.set(entry.path, texture);
        continue;
      }
      if (panoramas.has(entry.path)) texture.wrapT = ClampToEdgeWrapping;
      byPath.set(entry.path, texture);
    }
    return loaded({
      skies: new Map(index.skies.map((sky) => [sky.index, sky])),
      grounds: new Map(index.grounds.map((ground) => [ground.index, ground])),
      byPath,
      cubesByPath,
      averageByPath,
      unsupportedFormats: [...unsupported],
    });
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "环境库");
  }
}
