import {
  CompressedTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  RepeatWrapping,
  RGBA_BPTC_Format,
  RGBA_S3TC_DXT5_Format,
  RGB_S3TC_DXT1_Format,
  SRGBColorSpace,
  type CompressedPixelFormat,
} from "three";
import { requestBuffer, requestJson } from "./client";
import type { TextureLibraryIndex } from "./contracts";

export const TEXTURE_INDEX_URL = "/artifacts/texture-v1/index.json";
const ARTIFACT_BASE = "/artifacts/";

/** Cooked pixel format to the three.js constant, and the extension it needs. */
const FORMATS: Record<string, { format: CompressedPixelFormat; extension: string }> = {
  PF_BC7: { format: RGBA_BPTC_Format, extension: "EXT_texture_compression_bptc" },
  PF_DXT1: { format: RGB_S3TC_DXT1_Format, extension: "WEBGL_compressed_texture_s3tc" },
  PF_DXT5: { format: RGBA_S3TC_DXT5_Format, extension: "WEBGL_compressed_texture_s3tc" },
};

export interface TextureLibrary {
  /** Diffuse object path to its ready-to-bind texture. */
  byPath: Map<string, CompressedTexture>;
  /** Formats the index asked for that this browser cannot sample. */
  unsupportedFormats: string[];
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

function probeContext(): WebGL2RenderingContext | null {
  const canvas = document.createElement("canvas");
  return canvas.getContext("webgl2");
}

/**
 * Load the baked diffuse textures.
 *
 * Like the rest of the extracted game data this is optional: without it every
 * surface keeps its paint colour on white, which is what the viewer showed
 * before textures existed.
 */
export async function loadTextureLibrary(signal?: AbortSignal): Promise<TextureLibrary | null> {
  try {
    const index = await requestJson<TextureLibraryIndex>(TEXTURE_INDEX_URL, undefined, signal);
    if (index?.schemaVersion !== 1 || !Array.isArray(index.textures) || !index.url) return null;

    const url = new URL(index.url, new URL(ARTIFACT_BASE, window.location.href)).toString();
    const payload = await (await requestBuffer(url, signal)).arrayBuffer();
    if (payload.byteLength !== index.byteLength) throw new Error("Texture library byte length does not match its index");
    if ((await sha256(payload)) !== index.sha256.toLowerCase()) throw new Error("Texture library SHA-256 does not match its index");

    const available = supportedFormats(probeContext());
    const byPath = new Map<string, CompressedTexture>();
    const unsupported = new Set<string>();
    for (const entry of index.textures) {
      const descriptor = FORMATS[entry.pixelFormat];
      if (!descriptor || !available.has(entry.pixelFormat)) {
        unsupported.add(entry.pixelFormat);
        continue;
      }
      const mipmaps = entry.mips.map((mip) => ({
        data: new Uint8Array(payload, mip.byteOffset, mip.byteLength),
        width: mip.width,
        height: mip.height,
      }));
      const texture = new CompressedTexture(mipmaps as never, entry.width, entry.height, descriptor.format);
      // Wall and floor meshes address their maps well past 1.0, so wrapping is
      // required rather than cosmetic.
      texture.wrapS = RepeatWrapping;
      texture.wrapT = RepeatWrapping;
      texture.colorSpace = SRGBColorSpace;
      texture.minFilter = mipmaps.length > 1 ? LinearMipmapLinearFilter : LinearFilter;
      texture.magFilter = LinearFilter;
      texture.needsUpdate = true;
      byPath.set(entry.path, texture);
    }
    return { byPath, unsupportedFormats: [...unsupported] };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return null;
  }
}
