// 中文：探测浏览器是否使用硬件 GPU 渲染，并给出可读的诊断结论。

/**
 * Whether this browser will draw with the GPU, and what to say when it will not.
 *
 * WebGL is always "available" -- Chrome falls back to SwiftShader, a CPU
 * rasteriser, rather than failing outright, and the API gives no error when it
 * does. A map with ninety thousand instances under SwiftShader runs at a few
 * frames per second, which reads as a broken viewer rather than as a browser
 * running without hardware acceleration. So the fallback is detected here, once,
 * and named where the user can act on it.
 *
 * Two signals, because neither alone is enough. `failIfMajorPerformanceCaveat`
 * is the browser's own verdict and is the one that survives a masked renderer
 * string; the unmasked `RENDERER` catches the configurations where the caveat
 * flag is not set but the adapter is plainly a software one.
 */

// 中文：GPU 状态：硬加速 / 软件光栅器回退 / 无 WebGL2。
export type GpuStatus =
  /** A real adapter is drawing. */
  | "hardware"
  /** WebGL works, but a CPU rasteriser is behind it. */
  | "software"
  /** No WebGL2 context at all; nothing will draw. */
  | "unavailable";

export interface GpuReport {
  status: GpuStatus;
  /** The unmasked adapter string, when the browser exposes one. */
  adapter: string | null;
  /** What is wrong, in one clause; `null` when the GPU is doing the work. */
  reason: string | null;
  /** What the user can do about it; `null` when there is nothing to do. */
  remedy: string | null;
}

/**
 * The adapter policies WebGL lets a page request.
 *
 * They are preferences rather than stable hardware ids: the browser and the
 * operating system make the final choice. Probing each one shows whether this
 * browser currently resolves the policies to distinct adapters.
 */
export const GPU_PREFERENCES = ["default", "high-performance", "low-power"] as const;
export type GpuPreference = (typeof GPU_PREFERENCES)[number];

export interface GpuPreferenceOption {
  preference: GpuPreference;
  report: GpuReport;
}

export function isGpuPreference(value: unknown): value is GpuPreference {
  return typeof value === "string" && (GPU_PREFERENCES as readonly string[]).includes(value);
}

/**
 * Adapter names that mean "the CPU is drawing this".
 *
 * SwiftShader is Chrome's and Edge's fallback (and `SwANGLE` is Safari's),
 * llvmpipe and softpipe are Mesa's, and the Microsoft Basic Render Driver is
 * what Windows exposes with no usable display driver installed -- typically in a
 * VM or over a remote desktop session.
 */
const SOFTWARE_ADAPTER = /swiftshader|swangle|llvmpipe|softpipe|software (?:adapter|rasterizer)|basic render/i;

function contextAttributes(powerPreference: GpuPreference): WebGLContextAttributes {
  return {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference,
  };
}

const CANNOT_ACCELERATE_REMEDY =
  "请在浏览器设置中开启「使用图形加速功能」（chrome://settings/system 或 edge://settings/system）并重启浏览器；若仍未生效，请更新显卡驱动。远程桌面与虚拟机通常也无法提供硬件加速。";

const UNAVAILABLE: GpuReport = {
  status: "unavailable",
  adapter: null,
  reason: "浏览器未能创建 WebGL2 上下文",
  remedy: "请确认浏览器未禁用 WebGL，并使用较新版本的 Chrome 或 Edge 打开本页面。",
};

function probeContext(attributes: WebGLContextAttributes): WebGL2RenderingContext | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  try {
    return canvas.getContext("webgl2", attributes) as WebGL2RenderingContext | null;
  } catch {
    return null;
  }
}

/**
 * Hand back a probe context's GPU resources immediately.
 *
 * A browser allows on the order of sixteen live WebGL contexts per page and
 * evicts the oldest when that is exceeded -- and the oldest is the viewport.
 * A context left for the garbage collector is therefore a context the renderer
 * may lose, so every probe releases its own explicitly.
 */
function releaseContext(gl: WebGL2RenderingContext): void {
  gl.getExtension("WEBGL_lose_context")?.loseContext();
}

/**
 * Ask a throwaway context one question and drop it again.
 *
 * Capability probes have to run before the renderer exists -- the texture
 * library decides which cooked formats to decompress while the viewport is
 * still empty -- so they cannot borrow the renderer's own context.
 */
// 中文：用一次性上下文执行能力检测，用完立即释放以免占用上下文名额。
export function withProbeContext<T>(
  read: (gl: WebGL2RenderingContext) => T,
  fallback: T,
  powerPreference: GpuPreference = "high-performance",
): T {
  const gl = probeContext(contextAttributes(powerPreference));
  if (!gl) return fallback;
  try {
    return read(gl);
  } finally {
    releaseContext(gl);
  }
}

function readAdapter(gl: WebGLRenderingContext | WebGL2RenderingContext): string | null {
  try {
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const name = debug
      ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)
      : gl.getParameter(gl.RENDERER);
    return typeof name === "string" && name.length > 0 ? name : null;
  } catch {
    return null;
  }
}

function classifyAdapter(adapter: string | null, caveat: boolean): GpuReport {
  const software = caveat || (adapter !== null && SOFTWARE_ADAPTER.test(adapter));
  if (!software) return { status: "hardware", adapter, reason: null, remedy: null };
  return {
    status: "software",
    adapter,
    reason: adapter ? `当前由软件渲染器绘制（${adapter}）` : "浏览器报告当前无法使用硬件加速",
    remedy: CANNOT_ACCELERATE_REMEDY,
  };
}

/** Inspect the context that is actually attached to a live renderer. */
// 中文：根据真实渲染器上下文判断当前是否软件渲染。
export function gpuReportFromContext(gl: WebGLRenderingContext | WebGL2RenderingContext): GpuReport {
  return classifyAdapter(readAdapter(gl), false);
}

function inspect(powerPreference: GpuPreference): GpuReport {
  const attributes = contextAttributes(powerPreference);
  // The browser's own verdict first. Chrome returns null here, rather than a
  // context, precisely when it would have to fall back to SwiftShader.
  let caveat = false;
  let gl = probeContext({ ...attributes, failIfMajorPerformanceCaveat: true });
  if (!gl) {
    caveat = true;
    // A failed `getContext` creates no context, so the canvas that call was made
    // on is spent; this one starts fresh with the constraint relaxed.
    gl = probeContext(attributes);
  }
  if (!gl) return UNAVAILABLE;
  const adapter = readAdapter(gl);
  releaseContext(gl);
  return classifyAdapter(adapter, caveat);
}

const cached = new Map<GpuPreference, GpuReport>();

/**
 * The verdict, probed once per page.
 *
 * Hardware acceleration cannot change without restarting the browser, and a
 * policy is resolved when its context is created. Each policy is therefore
 * probed once and cached independently.
 */
// 中文：每种 GPU 偏好只探测一次并缓存结果。
export function gpuReport(powerPreference: GpuPreference = "high-performance"): GpuReport {
  const known = cached.get(powerPreference);
  if (known) return known;
  const report = inspect(powerPreference);
  cached.set(powerPreference, report);
  return report;
}

/** Whether the "GPU 加速" preference can be honoured at all. */
export function gpuAccelerationAvailable(powerPreference: GpuPreference = "high-performance"): boolean {
  return gpuReport(powerPreference).status === "hardware";
}

/** The adapters the browser actually returns for every selectable policy. */
export function gpuPreferenceOptions(): readonly GpuPreferenceOption[] {
  return GPU_PREFERENCES.map((preference) => ({ preference, report: gpuReport(preference) }));
}

/** Forget the cached verdict. Tests only. */
export function resetGpuReport(): void {
  cached.clear();
}
