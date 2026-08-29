import { afterEach, describe, expect, it, vi } from "vitest";
import { availableFormats, switchSafeFormats } from "../api/compressedTexture";
import type { GpuPreference } from "../scene/gpuSupport";

interface FakeContext {
  preference: GpuPreference;
  lost: boolean;
}

type ExtensionTable = Partial<Record<GpuPreference, readonly string[] | null>>;

function stubFormatsByPreference(table: ExtensionTable): FakeContext[] {
  const contexts: FakeContext[] = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((
    _type: string,
    attributes?: WebGLContextAttributes,
  ) => {
    const preference = (attributes?.powerPreference ?? "default") as GpuPreference;
    const extensions = table[preference];
    if (extensions === null || extensions === undefined) return null;
    const supported = new Set(extensions);
    const context: FakeContext = { preference, lost: false };
    contexts.push(context);
    return {
      getExtension: (name: string) => {
        if (name === "WEBGL_lose_context") {
          return { loseContext: () => { context.lost = true; } };
        }
        return supported.has(name) ? {} : null;
      },
    };
  }) as typeof HTMLCanvasElement.prototype.getContext);
  return contexts;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("compressed texture GPU compatibility", () => {
  it("keeps only formats supported by every selectable GPU policy", () => {
    const contexts = stubFormatsByPreference({
      default: ["WEBGL_compressed_texture_s3tc", "EXT_texture_compression_bptc"],
      "high-performance": [
        "WEBGL_compressed_texture_s3tc",
        "EXT_texture_compression_bptc",
        "EXT_texture_compression_rgtc",
      ],
      "low-power": ["WEBGL_compressed_texture_s3tc", "EXT_texture_compression_rgtc"],
    });

    expect([...switchSafeFormats("low-power")].sort()).toEqual(["PF_DXT1", "PF_DXT5"]);
    expect(new Set(contexts.map(({ preference }) => preference))).toEqual(new Set([
      "default",
      "high-performance",
      "low-power",
    ]));
    expect(contexts.every(({ lost }) => lost)).toBe(true);
  });

  it("treats an inconclusive policy probe as supporting no safe formats", () => {
    const contexts = stubFormatsByPreference({
      default: null,
      "high-performance": ["WEBGL_compressed_texture_s3tc", "EXT_texture_compression_bptc"],
      "low-power": ["WEBGL_compressed_texture_s3tc"],
    });

    expect(switchSafeFormats()).toEqual(new Set());
    expect(contexts).toHaveLength(2);
    expect(contexts.every(({ lost }) => lost)).toBe(true);
  });

  it("returns no compressed formats when a selectable policy supports none", () => {
    const contexts = stubFormatsByPreference({
      default: ["WEBGL_compressed_texture_s3tc"],
      "high-performance": [],
      "low-power": ["WEBGL_compressed_texture_s3tc"],
    });

    expect(switchSafeFormats()).toEqual(new Set());
    expect(contexts.every(({ lost }) => lost)).toBe(true);
  });

  it("returns no compressed formats when no policy can create a context", () => {
    const contexts = stubFormatsByPreference({
      default: null,
      "high-performance": null,
      "low-power": null,
    });

    expect(switchSafeFormats()).toEqual(new Set());
    expect(contexts).toHaveLength(0);
  });

  it("keeps the single-policy probe available for callers that do not hot-switch", () => {
    const contexts = stubFormatsByPreference({
      "high-performance": ["EXT_texture_compression_bptc"],
    });

    expect([...availableFormats()].sort()).toEqual(["PF_BC6H", "PF_BC7"]);
    expect(contexts.map(({ preference }) => preference)).toEqual(["high-performance"]);
    expect(contexts.every(({ lost }) => lost)).toBe(true);
  });
});
