// 中文：把烘焙好的压缩/未压缩纹理数据转换成 three.js 纹理，并处理格式与色彩空间。
import {
  ClampToEdgeWrapping,
  CompressedCubeTexture,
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
  RGB_BPTC_UNSIGNED_Format,
  RGB_S3TC_DXT1_Format,
  SRGBColorSpace,
  UnsignedByteType,
  type CompressedPixelFormat,
  type Texture,
} from "three";
import { GPU_PREFERENCES, withProbeContext, type GpuPreference } from "../scene/gpuSupport";
import type { TextureLibraryEntry } from "./contracts";

/**
 * How a cooked texture becomes one this browser can sample.
 *
 * Two baked libraries carry textures -- the map's own surfaces and the sky and
 * ground presets -- and the bakers write them in one format on purpose, so the
 * upload path is shared rather than copied. Getting a colour space or a mip
 * offset subtly different between the two would be invisible in review and
 * obvious on screen.
 */

/** Cooked pixel format to the three.js constant, and the extension it needs. */
// 中文：烘焙像素格式到 three.js 常量及所需 WebGL 扩展的映射。
const FORMATS: Record<string, { format: CompressedPixelFormat; extension: string }> = {
  PF_BC7: { format: RGBA_BPTC_Format, extension: "EXT_texture_compression_bptc" },
  PF_DXT1: { format: RGB_S3TC_DXT1_Format, extension: "WEBGL_compressed_texture_s3tc" },
  PF_DXT5: { format: RGBA_S3TC_DXT5_Format, extension: "WEBGL_compressed_texture_s3tc" },
  // Every normal map in the game is BC5: two channels, because a unit vector's
  // third component is implied. `ActorMaterial` rebuilds it in the shader.
  PF_BC5: { format: RED_GREEN_RGTC2_Format, extension: "EXT_texture_compression_rgtc" },
  // The sky light's HDR probe. BC6H stores half floats rather than bytes, so
  // this is the one format in the set whose texels are allowed above white --
  // which is the whole reason a probe is worth shipping instead of a gradient.
  PF_BC6H: { format: RGB_BPTC_UNSIGNED_Format, extension: "EXT_texture_compression_bptc" },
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
// 中文：只有颜色类贴图标记 sRGB，法线与 ORM 保持线性。
const COLOUR_ROLES = new Set(["diffuse", "mask"]);

/**
 * The one uncompressed format the cooked assets use.
 *
 * Three of the effects textures are 1x128 or 256x1 gradient ramps -- the fade
 * along a checkpoint beam, the falloff on a pickup ring -- which are too small
 * for block compression to be worth it, so the game ships them raw. They need
 * no extension and no capability probe, only a channel swap.
 */
// 中文：唯一使用的未压缩格式，只有渐变类小贴图会用到。
const UNCOMPRESSED_FORMAT = "PF_B8G8R8A8";

/** Every block-compressed format here is 4x4; nothing smaller is a valid level. */
const BLOCK_SIZE = 4;

/**
 * Which compressed formats this browser can sample.
 *
 * The blocks are shipped exactly as the game cooked them, so an unsupported
 * format cannot be worked around at load time. Probing up front lets those
 * textures be skipped -- their surfaces stay untextured -- instead of being
 * uploaded as garbage.
 */
// 中文：探测当前上下文支持的压缩格式集合。
export function supportedFormats(gl: WebGL2RenderingContext | WebGLRenderingContext | null): Set<string> {
  const supported = new Set<string>();
  if (!gl) return supported;
  for (const [name, { extension }] of Object.entries(FORMATS)) {
    if (gl.getExtension(extension)) supported.add(name);
  }
  return supported;
}

/** The answer from one policy's throwaway context. */
// 中文：在一次性上下文中探测某类 GPU 策略支持的格式。
export function availableFormats(powerPreference: GpuPreference = "high-performance"): Set<string> {
  return withProbeContext(supportedFormats, new Set<string>(), powerPreference);
}

/**
 * Formats that survive a switch between every renderer policy.
 *
 * Texture objects outlive the renderer when the user changes GPU, so three.js
 * uploads their same cooked blocks into the replacement context. Keeping a
 * format supported only by the initial adapter would make that upload fail on
 * a less capable one; filtering to the intersection avoids rebuilding both
 * libraries and every material that refers to them.
 *
 * The likely initial policy is probed first. A failed probe is deliberately an
 * empty set rather than something to skip: it cannot prove that a later live
 * renderer will also fail, so retaining a compressed format would not be safe.
 * Every successful probe hands its context straight back so this does not use
 * up the browser's small live-context budget.
 */
// 中文：取所有 GPU 策略的交集，避免切换显卡后纹理上传失败。
export function switchSafeFormats(preferredFirst: GpuPreference = "high-performance"): Set<string> {
  const preferences: readonly GpuPreference[] = [
    preferredFirst,
    ...GPU_PREFERENCES.filter((preference) => preference !== preferredFirst),
  ];
  let available: Set<string> | null = null;
  for (const preference of preferences) {
    const formats = availableFormats(preference);
    if (available === null) {
      available = formats;
      continue;
    }
    for (const format of available) {
      if (!formats.has(format)) available.delete(format);
    }
  }
  return available ?? new Set<string>();
}

/**
 * Build one raw BGRA mip chain into a texture.
 *
 * Unreal cooks these as B8G8R8A8 and WebGL has no BGRA upload path, so the two
 * outer channels are swapped in place on a copy of the payload. Only the top
 * mip is taken: the ramps are a couple of hundred texels and the chain exists
 * for a streaming system this viewer does not have.
 */
// 中文：构造未压缩纹理，并把 BGRA 就地交换成 RGBA（只取顶层 mip）。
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

// 中文：用整条 mip 链构造压缩纹理，多级时启用 mipmap 过滤。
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
 * otherwise take a whole library with it. The digest has already proved the
 * payload is exactly what the baker wrote, so a mip that does not fit is an
 * index the baker itself got wrong: worth naming, rather than reporting as a
 * browser that cannot sample the format.
 *
 * Only ranges are fatal. An entry with no mips at all cannot throw, so it is
 * left to be skipped like any other undecodable one.
 */
// 中文：返回首个越界 mip 所属路径，避免一条坏数据拖垮整库。
export function outOfRange(entry: TextureLibraryEntry, byteLength: number): string | null {
  for (const mip of entry.mips) {
    const raw = entry.pixelFormat === UNCOMPRESSED_FORMAT ? mip.width * mip.height * 4 : mip.byteLength;
    if (mip.byteOffset < 0 || raw < 0 || mip.byteOffset + raw > byteLength) return entry.path;
  }
  return null;
}

/** Faces packed into each of an entry's mips; one on any library that predates cubes. */
// 中文：兼容旧索引：未标记 slices 时按单面处理。
export function facesOf(entry: TextureLibraryEntry): number {
  return entry.slices && entry.slices > 1 ? entry.slices : 1;
}

/**
 * Build one cube out of an entry whose mips hold six faces each.
 *
 * The faces sit end to end in Unreal's order, which is the order WebGL wants
 * them in, so each face is a window into the payload at a stride of one face's
 * bytes -- nothing is copied. Every face carries the whole mip chain, because a
 * radiance map is built by convolving progressively rougher mips and a cube
 * without them convolves against its own top level.
 *
 * The chain stops at one block. three allocates a cube with `texStorage2D` and
 * then fills each level with `compressedTexSubImage2D`, and a sub-image smaller
 * than the format's own 4x4 block is not something the D3D backend will take --
 * it rejects the level and leaves it undefined, which for a probe means a
 * radiance map convolved partly out of uninitialised memory. The two levels
 * this drops are a 2x2 and a 1x1 that were a padded block each anyway.
 */
// 中文：按面切分载荷构造立方体贴图，丢弃小于 4x4 的 mip。
function compressedCube(
  entry: TextureLibraryEntry,
  payload: ArrayBuffer,
  format: CompressedPixelFormat,
  faces: number,
): Texture | null {
  const mips = entry.mips.filter((mip) => mip.width >= BLOCK_SIZE && mip.height >= BLOCK_SIZE);
  if (mips.length === 0) return null;
  const images = Array.from({ length: faces }, (_, face) => {
    const mipmaps = mips.map((mip) => {
      const stride = mip.byteLength / faces;
      return {
        data: new Uint8Array(payload, mip.byteOffset + face * stride, stride),
        width: mip.width,
        height: mip.height,
      };
    });
    return { width: mips[0].width, height: mips[0].height, mipmaps, isCompressedTexture: true };
  });
  const texture = new CompressedCubeTexture(images as never, format, UnsignedByteType);
  texture.minFilter = mips.length > 1 ? LinearMipmapLinearFilter : LinearFilter;
  return texture;
}

/**
 * One index entry, ready to bind -- or null when this browser cannot take it.
 *
 * Wall and floor meshes address their maps well past 1.0, and the effects
 * scroll theirs without bound, so wrapping is required rather than cosmetic.
 */
// 中文：按索引条目构造可直接绑定的纹理，不支持时返回 null。
export function textureFrom(entry: TextureLibraryEntry, payload: ArrayBuffer, available: Set<string>): Texture | null {
  const descriptor = FORMATS[entry.pixelFormat];
  const faces = facesOf(entry);
  const supported = descriptor !== undefined && available.has(entry.pixelFormat);
  const texture = entry.pixelFormat === UNCOMPRESSED_FORMAT
    ? uncompressedTexture(entry, payload)
    : supported
      ? faces > 1
        ? compressedCube(entry, payload, descriptor.format, faces)
        : compressedTexture(entry, payload, descriptor.format)
      : null;
  if (!texture) return null;
  // A cube addresses itself by direction, so there is no edge to repeat across
  // and clamping is what keeps a bilinear tap at a seam out of the far face.
  texture.wrapS = faces > 1 ? ClampToEdgeWrapping : RepeatWrapping;
  texture.wrapT = faces > 1 ? ClampToEdgeWrapping : RepeatWrapping;
  texture.colorSpace = COLOUR_ROLES.has(entry.role) ? SRGBColorSpace : NoColorSpace;
  texture.magFilter = LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

/** The average as the index states it, or null when it is unusable. */
// 中文：校验并返回索引给出的平均色，不可用时返回 null。
export function averageOf(entry: TextureLibraryEntry): [number, number, number] | null {
  const average = entry.average;
  if (!Array.isArray(average) || average.length < 3) return null;
  const channels = average.slice(0, 3).map(Number);
  if (!channels.every((channel) => Number.isFinite(channel) && channel >= 0 && channel <= 255)) return null;
  return [channels[0], channels[1], channels[2]];
}
