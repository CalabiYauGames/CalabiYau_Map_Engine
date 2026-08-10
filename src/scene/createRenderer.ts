import { NeutralToneMapping, SRGBColorSpace, WebGLRenderer } from "three";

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
export const DEFAULT_EXPOSURE = 1;

/**
 * The viewport's renderer, built for the adapter it is allowed to use.
 *
 * `powerPreference` and `antialias` are context creation attributes: neither can
 * be changed on a live context, which is why switching the GPU preference costs
 * a whole renderer rather than a setter. Accelerated asks for the discrete
 * adapter and multisamples the default framebuffer; the compatibility path asks
 * for the low-power one and drops both -- on a CPU rasteriser, which is the case
 * this path mostly exists for, MSAA is paid for per sample by the CPU.
 */
export function createRenderer(accelerated: boolean): WebGLRenderer {
  const renderer = new WebGLRenderer({
    antialias: accelerated,
    alpha: false,
    powerPreference: accelerated ? "high-performance" : "low-power",
  });
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = NeutralToneMapping;
  renderer.toneMappingExposure = DEFAULT_EXPOSURE;
  renderer.setPixelRatio(accelerated ? Math.min(window.devicePixelRatio || 1, 1.5) : 1);
  renderer.setClearColor(0x101820, 1);
  return renderer;
}
