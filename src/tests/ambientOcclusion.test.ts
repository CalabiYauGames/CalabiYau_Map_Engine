/**
 * The occlusion's parameters, checked where the picture cannot check them.
 *
 * Ambient occlusion darkens where surfaces meet, and the end-to-end run builds
 * a flat wall on flat ground -- geometry with no concave corner in it at all,
 * so the frame it draws is the same with the pass on or off. That is the right
 * answer, and it means the numbers themselves have to be pinned here: the ones
 * the game states are in centimetres and Unreal's own conventions, and every
 * one of the four has a different way of being wrong.
 */

import { describe, expect, it } from "vitest";
import { defaultPostProcess } from "../api/environmentDefaults";
import { AmbientOcclusion, ambientOcclusionUniforms } from "../scene/ssao/AmbientOcclusion";

/** What every shipped sky but 晴天 asks for. */
function gameOcclusion() {
  const post = defaultPostProcess();
  post.ambientOcclusion = {
    intensity: 0.7428569793701172,
    staticFraction: 0.6000000238418579,
    radius: 200,
    power: 1,
    fadeDistance: 14000,
    fadeRadius: 5000,
    quality: 50,
  };
  return post;
}

/** The pass's own uniforms, which is where the conversions land. */
function uniformsOf(pass: AmbientOcclusion): Record<string, { value: unknown }> {
  return (pass as unknown as { occlusion: { uniforms: Record<string, { value: unknown }> } }).occlusion.uniforms;
}

function fragmentOf(pass: AmbientOcclusion): string {
  return (pass as unknown as { occlusion: { fragmentShader: string } }).occlusion.fragmentShader;
}

describe("AmbientOcclusion.configure", () => {
  it("reads Unreal's centimetres as scene metres", () => {
    const pass = new AmbientOcclusion();
    pass.configure(gameOcclusion());
    const uniforms = uniformsOf(pass);
    // Two metres, which is twice the size of a block: the radius is what
    // decides whether this reads as a corner or as a bruise.
    expect(uniforms.radius.value).toBeCloseTo(2, 6);
    expect((uniforms.fade.value as { x: number; y: number }).x).toBeCloseTo(140, 6);
    expect((uniforms.fade.value as { x: number; y: number }).y).toBeCloseTo(1 / 50, 6);
    pass.dispose();
  });

  it("carries the intensity and the static fraction separately", () => {
    const pass = new AmbientOcclusion();
    pass.configure(gameOcclusion());
    const uniforms = uniformsOf(pass);
    // They multiply in the shader but they mean different things: intensity is
    // how dark the occlusion goes, and the static fraction is how much of it
    // reaches lighting Unreal treats as already baked -- which for a UGC map is
    // the sky light's diffuse and nothing else.
    expect(uniforms.intensity.value).toBeCloseTo(0.742857, 5);
    expect(uniforms.staticFraction.value).toBeCloseTo(0.6, 5);
    expect(uniforms.power.value).toBeCloseTo(1, 6);
    pass.dispose();
  });

  it("falls back to Unreal's own defaults when handed no chain", () => {
    const pass = new AmbientOcclusion();
    pass.configure(null);
    const uniforms = uniformsOf(pass);
    expect(uniforms.radius.value).toBeCloseTo(2, 6);
    expect(uniforms.intensity.value).toBeCloseTo(0.5, 6);
    expect(uniforms.power.value).toBeCloseTo(2, 6);
    expect(uniforms.staticFraction.value).toBeCloseTo(1, 6);
    pass.dispose();
  });

  it("keeps a power of zero out of the shader", () => {
    // `pow(x, 0)` is one everywhere, which would be an occlusion that occludes
    // nothing; a level could state it and this is not the place to find out.
    const post = gameOcclusion();
    post.ambientOcclusion.power = 0;
    const pass = new AmbientOcclusion();
    pass.configure(post);
    expect(uniformsOf(pass).power.value as number).toBeGreaterThan(0);
    pass.dispose();
  });
});

describe("the level's far fade", () => {
  /** What the shader computes: 0 = no occlusion here, 1 = full. */
  const strength = (pass: AmbientOcclusion, metres: number) => {
    const far = uniformsOf(pass).fade.value as { x: number; y: number };
    const away = Math.min(1, Math.max(0, (metres - far.x) * far.y));
    return 1 - away;
  };

  it("keeps contact occlusion at full strength throughout the near field", () => {
    const pass = new AmbientOcclusion();
    pass.configure(gameOcclusion());
    expect(strength(pass, 0)).toBeCloseTo(1, 6);
    expect(strength(pass, 2)).toBeCloseTo(1, 6);
    expect(strength(pass, 12)).toBeCloseTo(1, 6);
    expect(strength(pass, 26)).toBeCloseTo(1, 6);
    expect(strength(pass, 30)).toBeCloseTo(1, 6);
    pass.dispose();
  });

  it("fades over the cooked distance and radius", () => {
    const pass = new AmbientOcclusion();
    pass.configure(gameOcclusion());
    // 140 m out and 50 m of falloff, from this level's own numbers.
    expect(strength(pass, 140)).toBeCloseTo(1, 6);
    expect(strength(pass, 165)).toBeCloseTo(0.5, 6);
    expect(strength(pass, 190)).toBeCloseTo(0, 6);
    pass.dispose();
  });

  it("contains no viewer-only near fade", () => {
    const pass = new AmbientOcclusion();
    pass.configure(gameOcclusion());
    expect(uniformsOf(pass)).not.toHaveProperty("nearFade");
    expect(fragmentOf(pass)).not.toContain("nearFade");
    pass.dispose();
  });
});

describe("AmbientOcclusion.setEnabled", () => {
  it("stands the shared uniforms down when it is switched off", () => {
    const pass = new AmbientOcclusion();
    pass.setEnabled(true);
    ambientOcclusionUniforms.sceneAoReady.value = 1;
    pass.setEnabled(false);
    // Zero is what makes the patch safe in a material that never gets a buffer:
    // an unbound sampler reads as fully occluded, which would turn the ambient
    // off across the whole map.
    expect(ambientOcclusionUniforms.sceneAoReady.value).toBe(0);
    expect(ambientOcclusionUniforms.sceneAoMap.value).toBe(null);
    pass.dispose();
  });

  it("leaves a live pass alone when a replaced one is disposed", () => {
    // React's strict mode builds the viewport twice: the first pass is torn
    // down after the second is already running, and a teardown that cleared the
    // shared uniforms unconditionally would take the live one's buffer with it.
    const first = new AmbientOcclusion();
    first.setEnabled(true);
    const second = new AmbientOcclusion();
    second.setEnabled(true);
    ambientOcclusionUniforms.sceneAoReady.value = 1;
    first.dispose();
    expect(ambientOcclusionUniforms.sceneAoReady.value).toBe(1);
    second.dispose();
    expect(ambientOcclusionUniforms.sceneAoReady.value).toBe(0);
  });
});
