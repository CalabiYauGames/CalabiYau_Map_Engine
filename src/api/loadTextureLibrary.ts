import {
  CompressedTexture,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  NoColorSpace,
  RGBAFormat,
  RepeatWrapping,
  RED_GREEN_RGTC2_Format,
  RGBA_BPTC_Format,
  RGBA_S3TC_DXT5_Format,
  RGB_S3TC_DXT1_Format,
  SRGBColorSpace,
  UnsignedByteType,
  type CompressedPixelFormat,
  type Texture,
} from "three";
import { requestBuffer, requestJson } from "./client";
import { withProbeContext } from "../scene/gpuSupport";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
import type { TextureLibraryEntry, TextureLibraryIndex } from "./contracts";

export const TEXTURE_INDEX_URL = "/artifacts/texture-v1/index.json";
const ARTIFACT_BASE = "/artifacts/";

/** Cooked pixel format to the three.js constant, and the extension it needs. */
const FORMATS: Record<string, { format: CompressedPixelFormat; extension: string }> = {
  PF_BC7: { format: RGBA_BPTC_Format, extension: "EXT_texture_compression_bptc" },
  PF_DXT1: { format: RGB_S3TC_DXT1_Format, extension: "WEBGL_compressed_texture_s3tc" },
  PF_DXT5: { format: RGBA_S3TC_DXT5_Format, extension: "WEBGL_compressed_texture_s3tc" },
  // Every normal map in the game is BC5: two channels, because a unit vector's
  // third component is implied. `ActorMaterial` rebuilds it in the shader.
  PF_BC5: { format: RED_GREEN_RGTC2_Format, extension: "EXT_texture_compression_rgtc" },
};

/**
 * The roles whose texels are colour.
 *
 * A normal map and a packed occlusion/roughness/metalness map are measurements,
 * not pictures. Decoding either through the sRGB transfer function bends every
 * value away from what was authored -- a mid-grey roughness of 0.5 arrives as
 * 0.21 -- so only the diffuse and the opacity masks are tagged as colour. The
 * masks belong here rather than with the measurements because the game leaves
 * `SRGB` at its default on every one of them, so Unreal linearises them on the
 * way in and reading them any other way would reshape the falloff they carry.
 */
const COLOUR_ROLES = new Set(["diffuse", "mask"]);

/**
 * The one uncompressed format the cooked assets use.
 *
 * Three of the effects textures are 1x128 or 256x1 gradient ramps -- the fade
 * along a checkpoint beam, the falloff on a pickup ring -- which are too small
 * for block compression to be worth it, so the game ships them raw. They need
 * no extension and no capability probe, only a channel swap.
 */
const UNCOMPRESSED_FORMAT = "PF_B8G8R8A8";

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
  /** Formats the index asked for that this browser cannot sample. */
  unsupportedFormats: string[];
}

/** The average as the index states it, or null when it is unusable. */
function averageOf(entry: TextureLibraryEntry): [number, number, number] | null {
  const average = entry.average;
  if (!Array.isArray(average) || average.length < 3) return null;
  const channels = average.slice(0, 3).map(Number);
  if (!channels.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 255)) return null;
  return [channels[0], channels[1], channels[2]];
}

async function sha256(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (part) => part.toString(16).padStart(2, "0")).join("");
}

/**
 * Which compressed formats this browser can sample.
 *
 * The blocks are shipped exactly as the game cooked them, so an unsupported
 * format cannot be worked around at load time. Probing up front lets those
 * textures be skipped -- their surfaces stay untextured -- instead of being
 * uploaded as garbage.
 */
export function supportedFormats(gl: WebGL2RenderingContext | WebGLRenderingContext | null): Set<string> {
  const supported = new Set<string>();
  if (!gl) return supported;
  for (const [name, { extension }] of Object.entries(FORMATS)) {
    if (gl.getExtension(extension)) supported.add(name);
  }
  return supported;
}

/**
 * Build one raw BGRA mip chain into a texture.
 *
 * Unreal cooks these as B8G8R8A8 and WebGL has no BGRA upload path, so the two
 * outer channels are swapped in place on a copy of the payload. Only the top
 * mip is taken: the ramps are a couple of hundred texels and the chain exists
 * for a streaming system this viewer does not have.
 */
function uncompressedTexture(entry: TextureLibraryEntry, payload: ArrayBuffer): Texture | null {
  const mip = entry.mips[0];
  if (!mip || mip.byteLength < mip.width * mip.height * 4) return null;
  const bgra = new Uint8Array(payload, mip.byteOffset, mip.width * mip.height * 4);
  const rgba = new Uint8Array(bgra);
  for (let index = 0; index < rgba.length; index += 4) {
    const blue = rgba[index];
    rgba[index] = rgba[index + 2];
    rgba[index + 2] = blue;
  }
  const texture = new DataTexture(rgba, mip.width, mip.height, RGBAFormat, UnsignedByteType);
  texture.needsUpdate = true;
  return texture;
}

function compressedTexture(entry: TextureLibraryEntry, payload: ArrayBuffer, format: CompressedPixelFormat): Texture | null {
  if (entry.mips.length === 0) return null;
  const mipmaps = entry.mips.map((mip) => ({
    data: new Uint8Array(payload, mip.byteOffset, mip.byteLength),
    width: mip.width,
    height: mip.height,
  }));
  const texture = new CompressedTexture(mipmaps as never, entry.width, entry.height, format);
  texture.minFilter = mipmaps.length > 1 ? LinearMipmapLinearFilter : LinearFilter;
  return texture;
}

/**
 * The first mip whose bytes fall outside the payload.
 *
 * Every view built below is a window into one shared `ArrayBuffer`, and an
 * out-of-range window throws where it is constructed -- one bad entry would
 * otherwise take all two hundred and fifty-odd textures with it. The digest
 * above has already proved the payload is exactly what the baker wrote, so a
 * mip that does not fit is an index the baker itself got wrong: worth naming,
 * rather than reporting as a browser that cannot sample the format.
 *
 * Only ranges are fatal. An entry with no mips at all cannot throw, so it is
 * left to be skipped like any other undecodable one.
 */
function outOfRange(entry: TextureLibraryEntry, byteLength: number): string | null {
  for (const mip of entry.mips) {
    const raw = entry.pixelFormat === UNCOMPRESSED_FORMAT ? mip.width * mip.height * 4 : mip.byteLength;
    if (mip.byteOffset < 0 || raw < 0 || mip.byteOffset + raw > byteLength) return entry.path;
  }
  return null;
}

/**
 * Load the baked diffuse textures.
 *
 * Like the rest of the extracted game data this is optional: without it every
 * surface keeps its paint colour on white, which is what the viewer showed
 * before textures existed.
 */
export async function loadTextureLibrary(signal?: AbortSignal): Promise<ArtifactResult<TextureLibrary>> {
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
    if (payload.byteLength !== index.byteLength || (await sha256(payload)) !== index.sha256.toLowerCase()) {
      return invalid("贴图库数据与索引不一致，请重新运行 tools.map_baker textures");
    }
    for (const entry of index.textures) {
      const mismatched = outOfRange(entry, payload.byteLength);
      if (mismatched) return invalid(`贴图库索引中 ${mismatched} 的分级范围超出数据长度`);
    }

    // Through a throwaway context that hands itself back: the viewport's own
    // renderer does not exist yet at boot, and a probe context left alive
    // counts against the page's context budget for the whole session.
    const available = withProbeContext(supportedFormats, new Set<string>());
    const byPath = new Map<string, Texture>();
    const averageByPath = new Map<string, [number, number, number]>();
    const unsupported = new Set<string>();
    for (const entry of index.textures) {
      // Before the upload, and independent of it: a base colour is data the
      // solver reads, so an unsampleable format still gives up its average.
      const average = averageOf(entry);
      if (average) averageByPath.set(entry.path, average);
      const descriptor = FORMATS[entry.pixelFormat];
      const texture = entry.pixelFormat === UNCOMPRESSED_FORMAT
        ? uncompressedTexture(entry, payload)
        : descriptor && available.has(entry.pixelFormat)
          ? compressedTexture(entry, payload, descriptor.format)
          : null;
      if (!texture) {
        unsupported.add(entry.pixelFormat);
        continue;
      }
      // Wall and floor meshes address their maps well past 1.0, and the effects
      // scroll theirs without bound, so wrapping is required rather than
      // cosmetic.
      texture.wrapS = RepeatWrapping;
      texture.wrapT = RepeatWrapping;
      texture.colorSpace = COLOUR_ROLES.has(entry.role) ? SRGBColorSpace : NoColorSpace;
      texture.magFilter = LinearFilter;
      texture.needsUpdate = true;
      byPath.set(entry.path, texture);
    }
    return loaded({ byPath, averageByPath, unsupportedFormats: [...unsupported] });
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "贴图库");
  }
}
