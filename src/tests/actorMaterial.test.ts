import { describe, expect, it } from "vitest";
import { AdditiveBlending, DoubleSide, FrontSide, MeshBasicMaterial, MeshStandardMaterial, NormalBlending, ShaderLib, Texture } from "three";
import type { AssetPart } from "../api/loadAssetMap";
import {
  actorTime,
  advanceActorTime,
  applyCellTiling,
  CELL_TILING_ANCHOR,
  clearSceneDepth,
  createActorMaterial,
  isBlended,
  isShapeless,
  needsSceneDepth,
  sceneDepthAvailable,
  setSceneDepth,
  surfaceKey,
} from "../scene/actors/ActorMaterial";

function surface(overrides: Partial<AssetPart> = {}): AssetPart {
  return {
    assetKey: "a",
    mode: "opaque",
    opacity: 1,
    alphaTest: 0,
    twoSided: false,
    diffuse: "",
    normal: "",
    orm: "",
    ormPacking: "ORM",
    tint: [1, 1, 1],
    unlit: false,
    uvTiling: [1, 1],
    uvPan: [0, 0],
    mask: "",
    maskChannel: "r",
    maskIntensity: 1,
    maskTiling: [1, 1],
    maskOffset: [0, 0],
    maskPan: [0, 0],
    maskClamp: [false, false],
    depthFade: 0,
    animation: null,
    ...overrides,
  };
}

describe("actor materials", () => {
  it("draws a solid surface with no blending and full depth", () => {
    const material = createActorMaterial(surface());
    expect(material.transparent).toBe(false);
    expect(material.depthWrite).toBe(true);
    expect(material.alphaTest).toBe(0);
    expect(material.blending).toBe(NormalBlending);
    expect(material.side).toBe(FrontSide);
  });

  it("cuts a masked surface out of its alpha without turning it transparent", () => {
    // Foliage is a few crossed quads whose shape is entirely in the alpha
    // channel: without the test it is a solid rectangle, and with transparency
    // it would stop writing the depth its own leaves need.
    const material = createActorMaterial(surface({ mode: "masked", alphaTest: 0.75 }));
    expect(material.alphaTest).toBe(0.75);
    expect(material.transparent).toBe(false);
    expect(material.depthWrite).toBe(true);
  });

  it("gives a translucent surface its own opacity and no depth writes", () => {
    const material = createActorMaterial(surface({ mode: "translucent", opacity: 0.2, diffuse: "/Game/T.T" }));
    expect(material.transparent).toBe(true);
    expect(material.opacity).toBe(0.2);
    expect(material.depthWrite).toBe(false);
    expect(material.blending).toBe(NormalBlending);
  });

  it("adds an additive surface to what is behind it", () => {
    const material = createActorMaterial(surface({ mode: "additive", opacity: 1, diffuse: "/Game/T.T" }));
    expect(material.blending).toBe(AdditiveBlending);
    expect(material.transparent).toBe(true);
    expect(material.depthWrite).toBe(false);
  });

  describe("shapeless volumes", () => {
    it("counts a blended surface with no texture, and only that", () => {
      expect(isShapeless(surface({ mode: "translucent", diffuse: "" }))).toBe(true);
      expect(isShapeless(surface({ mode: "additive", diffuse: "" }))).toBe(true);
      expect(isShapeless(surface({ mode: "translucent", diffuse: "/Game/T.T" }))).toBe(false);
      expect(isShapeless(surface({ mode: "opaque", diffuse: "" }))).toBe(false);
    });

    it("does not count one whose shape is in an opacity mask", () => {
      // Three of the map's parts carry a mask and no colour map at all. Their
      // shape is the mask, so treating them as shapeless would both take the
      // silhouette fade they do not need and have them write depth.
      expect(isShapeless(surface({ mode: "translucent", diffuse: "", mask: "/Game/M.M" }))).toBe(false);
      const material = createActorMaterial(surface({ mode: "translucent", opacity: 0.2, mask: "/Game/M.M" }), { mask: new Texture() });
      expect(material.depthWrite).toBe(false);
    });

    it("writes depth so a stack of them tints a pixel once", () => {
      // The map is built out of eighteen thousand one-metre air walls at a fifth
      // opacity: ten between the camera and a wall stack up to nine tenths
      // white, and the interior of every building disappears. They are drawn
      // last, so the depth they write can only reject each other.
      const material = createActorMaterial(surface({ mode: "translucent", opacity: 0.2 }));
      expect(material.transparent).toBe(true);
      expect(material.depthWrite).toBe(true);
    });

    it("takes its shape from its silhouette instead of a texture", () => {
      const shader = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} };
      createActorMaterial(surface({ mode: "translucent", opacity: 0.2 })).onBeforeCompile(shader as never, null as never);
      expect(shader.vertexShader).toContain("vFacing =");
      expect(shader.vertexShader.indexOf("varying float vFacing;")).toBeLessThan(shader.vertexShader.indexOf("void main() {"));
      expect(shader.fragmentShader).toContain("diffuseColor.a *= mix(");
    });

    it("leaves a textured volume's own alpha alone", () => {
      const shader = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} };
      createActorMaterial(surface({ mode: "translucent", diffuse: "/Game/T.T" }), { map: new Texture() })
        .onBeforeCompile(shader as never, null as never);
      expect(shader.fragmentShader).toBe(ShaderLib.standard.fragmentShader);
    });
  });

  it("draws a two-sided material from behind", () => {
    expect(createActorMaterial(surface({ twoSided: true })).side).toBe(DoubleSide);
  });

  it("counts translucent and additive as the surfaces drawn last", () => {
    expect([isBlended("opaque"), isBlended("masked"), isBlended("translucent"), isBlended("additive")])
      .toEqual([false, false, true, true]);
  });

  describe("unlit surfaces", () => {
    it("shades a lit surface and does not shade an unlit one", () => {
      // An unlit material has no shading stage at all, which is what keeps a
      // beam uniformly bright instead of falling off away from the key light.
      expect(createActorMaterial(surface())).toBeInstanceOf(MeshStandardMaterial);
      expect(createActorMaterial(surface({ unlit: true }))).toBeInstanceOf(MeshBasicMaterial);
    });

    it("carries a colour past white without clamping it", () => {
      // `Color.setRGB` writes the working colour space, which is linear, and
      // Unreal's parameter is linear too, so the value survives unconverted.
      const material = createActorMaterial(surface({ unlit: true, tint: [50, 28.32, 0] }));
      expect([material.color.r, material.color.g, material.color.b]).toEqual([50, 28.32, 0]);
    });

    it("leaves a lit surface white so its instance paint shows", () => {
      expect(createActorMaterial(surface()).color.getHex()).toBe(0xffffff);
    });
  });

  describe("the scroll clock", () => {
    it("accumulates deltas so a paused viewer resumes rather than jumps", () => {
      const before = actorTime();
      advanceActorTime(0.25);
      advanceActorTime(0.25);
      expect(actorTime() - before).toBeCloseTo(0.5);
    });
  });

  describe("batch keys", () => {
    it("separates every property a single material cannot express at once", () => {
      const base = surface({ mode: "translucent", opacity: 0.2, diffuse: "/Game/T.T" });
      const keys = [
        base,
        { ...base, mode: "additive" as const },
        { ...base, opacity: 1 },
        { ...base, twoSided: true },
        { ...base, diffuse: "/Game/U.U" },
        { ...base, mode: "masked" as const, alphaTest: 0.5 },
        { ...base, unlit: true },
        { ...base, tint: [2, 1, 1] as [number, number, number] },
        { ...base, uvTiling: [6, 3] as [number, number] },
        { ...base, uvPan: [0.12, 0.67] as [number, number] },
        { ...base, mask: "/Game/M.M" },
        { ...base, mask: "/Game/M.M", maskChannel: "a" as const },
        { ...base, mask: "/Game/M.M", maskIntensity: 2 },
        { ...base, mask: "/Game/M.M", maskTiling: [3, 1] as [number, number] },
        { ...base, mask: "/Game/M.M", maskOffset: [0.04, 0] as [number, number] },
        { ...base, mask: "/Game/M.M", maskPan: [0, 0.5] as [number, number] },
        { ...base, mask: "/Game/M.M", maskClamp: [true, false] as [boolean, boolean] },
        { ...base, depthFade: 3 },
      ].map(surfaceKey);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it("keeps parts that differ only in geometry in one batch", () => {
      expect(surfaceKey(surface({ assetKey: "wall" }))).toBe(surfaceKey(surface({ assetKey: "floor" })));
    });

    it("keeps a stretched instance in the same batch as an unstretched one", () => {
      // Per-cell tiling reads the scale out of the instance matrix in the
      // shader, so stretching an actor must not fragment the batch.
      expect(surfaceKey(surface({ diffuse: "/Game/T.T" }))).toBe(surfaceKey(surface({ diffuse: "/Game/T.T" })));
    });
  });

  describe("per-cell tiling", () => {
    it("splices into the point where the instance matrix comes into scope", () => {
      // three computes vMapUv in `uv_vertex`, several chunks before
      // `batching_vertex` declares `batchingMatrix`, so the varying has to be
      // recomputed rather than patched in place.
      const stock = ShaderLib.standard.vertexShader;
      expect(stock).toContain(CELL_TILING_ANCHOR);
      expect(stock.indexOf("#include <uv_vertex>")).toBeLessThan(stock.indexOf(CELL_TILING_ANCHOR));

      const patched = applyCellTiling(stock);
      expect(patched).not.toBe(stock);
      expect(patched).toContain(CELL_TILING_ANCHOR);
      expect(patched).toContain("vec2 cellUv = uv * cells * uvTiling + uvPan * uvTime;");
      expect(patched).toContain("vMapUv = ( mapTransform * vec3( cellUv, 1 ) ).xy;");
      // Every map of the set walks the same surface, so a stretched block tiles
      // its normal and roughness with its colour rather than smearing them.
      expect(patched).toContain("vNormalMapUv = ( normalMapTransform * vec3( cellUv, 1 ) ).xy;");
      expect(patched).toContain("vRoughnessMapUv = ( roughnessMapTransform * vec3( cellUv, 1 ) ).xy;");
    });

    it("declares the animation uniforms ahead of the body that reads them", () => {
      const patched = applyCellTiling(ShaderLib.standard.vertexShader);
      for (const uniform of ["uniform vec2 uvTiling;", "uniform vec2 uvPan;", "uniform float uvTime;"]) {
        expect(patched.indexOf(uniform)).toBeGreaterThan(-1);
        expect(patched.indexOf(uniform)).toBeLessThan(patched.indexOf(CELL_TILING_ANCHOR));
      }
    });

    it("patches both shading models, and keeps their programs apart", () => {
      // three reuses a compiled program by cache key, and the stock key knows
      // nothing about `onBeforeCompile`, so a shared marker is what keeps a
      // patched material off the unpatched program the helpers compile.
      const compile = (
        material: { onBeforeCompile: (shader: never, renderer: never) => void },
        stock: string,
      ): string => {
        const shader = { vertexShader: stock, uniforms: {} };
        material.onBeforeCompile(shader as never, null as never);
        return shader.vertexShader;
      };
      const lit = createActorMaterial(surface({ diffuse: "/Game/T.T" }), { map: new Texture() });
      const unlit = createActorMaterial(surface({ diffuse: "/Game/T.T", unlit: true }), { map: new Texture() });
      expect(compile(lit, ShaderLib.standard.vertexShader)).toContain("cellScale");
      expect(compile(unlit, ShaderLib.basic.vertexShader)).toContain("cellScale");
      expect(lit.customProgramCacheKey()).not.toBe(unlit.customProgramCacheKey());
    });

    it("hands the material its own tiling and scroll speed as uniforms", () => {
      const material = createActorMaterial(
        surface({ diffuse: "/Game/T.T", uvTiling: [6, 3], uvPan: [0.12, 0.67] }),
        { map: new Texture() },
      );
      const shader = { vertexShader: ShaderLib.standard.vertexShader, uniforms: {} as Record<string, { value: unknown }> };
      material.onBeforeCompile(shader as never, null as never);
      expect(shader.uniforms.uvTiling.value).toMatchObject({ x: 6, y: 3 });
      expect(shader.uniforms.uvPan.value).toMatchObject({ x: 0.12, y: 0.67 });
    });

    it("shares one clock across every animated material", () => {
      const first = createActorMaterial(surface({ diffuse: "/Game/T.T", uvPan: [1, 0] }), { map: new Texture() });
      const second = createActorMaterial(surface({ diffuse: "/Game/U.U", uvPan: [0, 1] }), { map: new Texture() });
      const compile = (material: { onBeforeCompile: (shader: never, renderer: never) => void }) => {
        const shader = { vertexShader: ShaderLib.standard.vertexShader, uniforms: {} as Record<string, { value: number }> };
        material.onBeforeCompile(shader as never, null as never);
        return shader.uniforms.uvTime;
      };
      expect(compile(first)).toBe(compile(second));
    });

    it("only patches a material that samples a texture", () => {
      // three gives every material a no-op `onBeforeCompile`, so what is
      // asserted is the effect rather than the hook's presence.
      const shader = { vertexShader: ShaderLib.standard.vertexShader, uniforms: {} };
      createActorMaterial(surface()).onBeforeCompile(shader as never, null as never);
      expect(shader.vertexShader).toBe(ShaderLib.standard.vertexShader);
    });
  });

  describe("the opacity mask", () => {
    /** Compile one surface against the shading model it would really use. */
    const compile = (part: AssetPart, textures: Record<string, Texture> = {}) => {
      const stock = part.unlit ? ShaderLib.basic : ShaderLib.standard;
      const shader = {
        vertexShader: stock.vertexShader,
        fragmentShader: stock.fragmentShader,
        uniforms: {} as Record<string, { value: unknown }>,
      };
      createActorMaterial(part, textures).onBeforeCompile(shader as never, null as never);
      return shader;
    };

    it("multiplies the mask into opacity after the colour map and the paint", () => {
      // The mask is what an effects card is cut to: without it a card covers
      // its whole quad at a constant alpha, which is a hard-edged slab of
      // scrolling noise instead of a wisp.
      const shader = compile(
        surface({ mode: "additive", unlit: true, diffuse: "/Game/T.T", mask: "/Game/M.M" }),
        { map: new Texture(), mask: new Texture() },
      );
      expect(shader.fragmentShader).toContain("texture2D( maskMap, actorMaskUv ).r");
      expect(shader.fragmentShader.indexOf("#include <color_fragment>"))
        .toBeLessThan(shader.fragmentShader.indexOf("actorMaskUv"));
      expect(shader.vertexShader).toContain("vActorUv = uv;");
      expect(shader.uniforms.maskMap.value).toBeInstanceOf(Texture);
    });

    it("reads the channel the material declares", () => {
      const alpha = compile(
        surface({ mode: "additive", unlit: true, mask: "/Game/M.M", maskChannel: "a" }),
        { mask: new Texture() },
      );
      expect(alpha.fragmentShader).toContain("texture2D( maskMap, actorMaskUv ).a");
    });

    it("addresses the mask in the mesh's own UV rather than the tiled one", () => {
      // A stretched block tiles its colour per cell; tiling the mask instead
      // would repeat the edge falloff through the middle of the card.
      const shader = compile(
        surface({ mode: "additive", unlit: true, diffuse: "/Game/T.T", mask: "/Game/M.M", uvTiling: [6, 3] }),
        { map: new Texture(), mask: new Texture() },
      );
      expect(shader.fragmentShader).toContain("vActorUv * maskTiling");
      expect(shader.vertexShader).toContain("cellScale");
    });

    it("clamps per axis, because one mask map is shared by materials that disagree", () => {
      const shader = compile(
        surface({ mode: "additive", unlit: true, mask: "/Game/M.M", maskClamp: [false, true] }),
        { mask: new Texture() },
      );
      expect(shader.fragmentShader).toContain("clamp( actorMaskUv, 0.0, 1.0 )");
      expect(shader.uniforms.maskClamp.value).toMatchObject({ x: 0, y: 1 });
    });

    it("leaves a surface with no mask untouched", () => {
      const shader = compile(surface({ mode: "additive", unlit: true, diffuse: "/Game/T.T" }), { map: new Texture() });
      expect(shader.fragmentShader).not.toContain("maskMap");
    });
  });

  describe("the depth fade", () => {
    const compile = (part: AssetPart) => {
      const shader = {
        vertexShader: ShaderLib.basic.vertexShader,
        fragmentShader: ShaderLib.basic.fragmentShader,
        uniforms: {} as Record<string, { value: unknown }>,
      };
      createActorMaterial(part).onBeforeCompile(shader as never, null as never);
      return shader;
    };

    it("counts a blended surface that declares a distance, and only that", () => {
      expect(needsSceneDepth(surface({ mode: "additive", depthFade: 3 }))).toBe(true);
      expect(needsSceneDepth(surface({ mode: "translucent", depthFade: 3 }))).toBe(true);
      // An opaque surface has already occluded whatever it would fade against.
      expect(needsSceneDepth(surface({ mode: "opaque", depthFade: 3 }))).toBe(false);
      expect(needsSceneDepth(surface({ mode: "additive", depthFade: 0 }))).toBe(false);
    });

    it("fades against the depth the prepass left, over the material's distance", () => {
      const shader = compile(surface({ mode: "additive", unlit: true, depthFade: 3 }));
      expect(shader.fragmentShader).toContain("texture2D( sceneDepthMap, gl_FragCoord.xy / sceneDepthSize )");
      expect(shader.fragmentShader).toContain("/ depthFadeDistance");
      expect(shader.uniforms.depthFadeDistance.value).toBe(3);
    });

    it("stands down when no depth texture exists rather than erasing the surface", () => {
      // An unbound sampler reads zero, which converts to the near plane and
      // would fade every effect in the map to nothing. The prepass is skipped
      // without acceleration and rebuilt with the renderer, so a compiled
      // material routinely outlives the texture it was compiled against.
      clearSceneDepth();
      expect(sceneDepthAvailable()).toBe(false);
      const shader = compile(surface({ mode: "additive", unlit: true, depthFade: 3 }));
      expect(shader.fragmentShader).toContain("mix( 1.0, actorFade, sceneDepthReady )");
      expect(shader.uniforms.sceneDepthReady.value).toBe(0);

      setSceneDepth(new Texture(), 1920, 1080, 0.01, 2500);
      expect(sceneDepthAvailable()).toBe(true);
      // One shared set of uniforms, so the material compiled before the pass
      // existed is already reading it.
      expect(shader.uniforms.sceneDepthReady.value).toBe(1);
      expect(shader.uniforms.sceneDepthSize.value).toMatchObject({ x: 1920, y: 1080 });
      expect(shader.uniforms.sceneDepthRange.value).toMatchObject({ x: 0.01, y: 2500 });
      clearSceneDepth();
    });

    it("composes with the mask, both landing after the colour map", () => {
      const stock = ShaderLib.basic;
      const shader = {
        vertexShader: stock.vertexShader,
        fragmentShader: stock.fragmentShader,
        uniforms: {} as Record<string, { value: unknown }>,
      };
      createActorMaterial(
        surface({ mode: "additive", unlit: true, diffuse: "/Game/T.T", mask: "/Game/M.M", depthFade: 3 }),
        { map: new Texture(), mask: new Texture() },
      ).onBeforeCompile(shader as never, null as never);
      expect(shader.fragmentShader).toContain("texture2D( maskMap, actorMaskUv ).r");
      expect(shader.fragmentShader).toContain("actorFade");
      const anchor = shader.fragmentShader.indexOf("#include <alphamap_fragment>");
      expect(anchor).toBeGreaterThan(-1);
      expect(shader.fragmentShader.indexOf("actorMaskUv =")).toBeGreaterThan(anchor);
      expect(shader.fragmentShader.indexOf("float actorFade")).toBeGreaterThan(anchor);
    });
  });
});
