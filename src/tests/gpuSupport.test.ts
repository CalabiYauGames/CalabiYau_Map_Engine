import { afterEach, describe, expect, it, vi } from "vitest";
import { gpuAccelerationAvailable, gpuReport, resetGpuReport, withProbeContext } from "../scene/gpuSupport";

const UNMASKED_RENDERER = 0x9246;

interface FakeContext {
  attributes: WebGLContextAttributes | undefined;
  lost: boolean;
}

/**
 * A canvas that answers `getContext` the way a browser in a given configuration
 * would: `null` when the caveat flag is set and the machine has no GPU behind
 * the browser, and an object naming the adapter otherwise.
 */
function stubCanvas(options: { adapter: string | null; caveat?: boolean; contexts?: FakeContext[]; debugExtension?: boolean }) {
  const contexts = options.contexts ?? [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((
    _type: string,
    attributes?: WebGLContextAttributes,
  ) => {
    if (options.adapter === null) return null;
    if (attributes?.failIfMajorPerformanceCaveat && options.caveat) return null;
    const context: FakeContext = { attributes, lost: false };
    contexts.push(context);
    return {
      RENDERER: 0x1f01,
      getExtension: (name: string) => {
        if (name === "WEBGL_lose_context") return { loseContext: () => { context.lost = true; } };
        if (name === "WEBGL_debug_renderer_info") {
          return options.debugExtension === false ? null : { UNMASKED_RENDERER_WEBGL: UNMASKED_RENDERER };
        }
        return null;
      },
      getParameter: () => options.adapter,
    };
  }) as typeof HTMLCanvasElement.prototype.getContext);
  return contexts;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetGpuReport();
});

describe("gpu probe", () => {
  it("reports the adapter when the browser hands over a hardware context", () => {
    stubCanvas({ adapter: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)" });
    const report = gpuReport();
    expect(report.status).toBe("hardware");
    expect(report.adapter).toContain("GeForce");
    expect(report.reason).toBeNull();
    expect(report.remedy).toBeNull();
    expect(gpuAccelerationAvailable()).toBe(true);
  });

  // The case the setting exists for: WebGL works, so nothing errors, but every
  // pixel is being rasterised by the CPU.
  it("names the software rasteriser rather than calling it a working GPU", () => {
    stubCanvas({ adapter: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))" });
    const report = gpuReport();
    expect(report.status).toBe("software");
    expect(report.reason).toContain("SwiftShader");
    expect(report.remedy).toBeTruthy();
    expect(gpuAccelerationAvailable()).toBe(false);
  });

  // Masked adapter strings are common, so the browser's own refusal to hand out
  // a caveat-free context has to be enough on its own.
  it("trusts failIfMajorPerformanceCaveat even when the adapter name looks fine", () => {
    stubCanvas({ adapter: "Generic Renderer", caveat: true });
    const report = gpuReport();
    expect(report.status).toBe("software");
    expect(gpuAccelerationAvailable()).toBe(false);
  });

  it("reports no WebGL2 at all as its own case", () => {
    stubCanvas({ adapter: null });
    const report = gpuReport();
    expect(report.status).toBe("unavailable");
    expect(report.adapter).toBeNull();
    expect(report.remedy).toBeTruthy();
  });

  it("falls back to the masked RENDERER when the debug extension is withheld", () => {
    stubCanvas({ adapter: "WebKit WebGL", debugExtension: false });
    expect(gpuReport().adapter).toBe("WebKit WebGL");
  });

  // A page gets a handful of live contexts before the browser starts evicting
  // the oldest -- which would be the viewport's.
  it("releases every context it opens", () => {
    const contexts = stubCanvas({ adapter: "Intel(R) Iris(R) Xe Graphics", contexts: [] });
    gpuReport();
    withProbeContext(() => "read", "fallback");
    expect(contexts).not.toHaveLength(0);
    expect(contexts.every((context) => context.lost)).toBe(true);
  });

  it("probes once and reuses the verdict", () => {
    const contexts = stubCanvas({ adapter: "Intel(R) Iris(R) Xe Graphics", contexts: [] });
    const first = gpuReport();
    expect(gpuReport()).toBe(first);
    expect(contexts).toHaveLength(1);
  });

  it("hands back the fallback when a probe context cannot be created", () => {
    stubCanvas({ adapter: null });
    expect(withProbeContext(() => "read", "fallback")).toBe("fallback");
  });
});
