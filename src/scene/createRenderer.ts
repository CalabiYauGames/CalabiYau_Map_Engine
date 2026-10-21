import { NeutralToneMapping, SRGBColorSpace, WebGLRenderer } from "three";
import type { GpuPreference } from "./gpuSupport";

// 中文：创建视口 WebGL 渲染器（色彩空间、色调映射、像素比等初始化）。

/**
 * Exposure the whole image is graded at.
 *
 * The map is lit to read like the game's own creator mode: bright, low
 * contrast, and with the emissive surfaces well above white so the bloom pass
 * has something to find. That headroom is exactly what a filmic curve spends
 * its shoulder on, so the tone map is the neutral one -- ACES pulled the
 * saturated team volumes towards orange and flattened the blue markers into
 * each other.
 */
// 中文：曝光值；整体画面按该值做中性色调映射。
export const DEFAULT_EXPOSURE = 1;

/**
 * The viewport's renderer, built for the adapter it is allowed to use.
 *
 * `powerPreference` and `antialias` are context creation attributes: neither can
 * be changed on a live context, which is why switching the GPU preference or
 * turning antialiasing off costs a whole renderer rather than a setter.
 * Accelerated uses the adapter policy selected in settings. The compatibility
 * path asks for the low-power one and drops multisampling with it -- on a CPU
 * rasteriser, which is the case that path mostly exists for, MSAA is paid for
 * per sample by the CPU.
 *
 * `antialias` only decides the default framebuffer, which is what the viewport
 * draws into while bloom is off. With bloom on the scene goes through a composer
 * target instead and the sample count is that target's -- see `ScenePost`.
 */
// 中文：硬件加速、MSAA 与 GPU 偏好均属创建期属性，改变需重建渲染器。
export function createRenderer(
  accelerated: boolean,
  antialias = accelerated,
  powerPreference: GpuPreference = accelerated ? "high-performance" : "low-power",
): WebGLRenderer {
  const renderer = new WebGLRenderer({
    antialias: accelerated && antialias,
    alpha: false,
    powerPreference,
  });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = DEFAULT_EXPOSURE;
  renderer.setPixelRatio(accelerated ? Math.min(window.devicePixelRatio || 1, 1.5) : 1);
  renderer.setClearColor(0x101820, 1);
  return renderer;
}
