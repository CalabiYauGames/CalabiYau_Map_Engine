/**
 * The anchors every shader patch is spliced onto, checked against the shaders
 * they are spliced into.
 *
 * All of it exists because of one bug, and it is a bug that leaves no trace:
 * three resolves `#include` *after* `onBeforeCompile` runs, so a patch aimed at
 * a line that only appears once a chunk has been expanded matches nothing at
 * all -- and `String.replace` returns the string unchanged rather than failing.
 * The material then compiles perfectly and quietly does none of what it was
 * patched to do. The sun's shadows shipped that way for exactly one run of the
 * end-to-end script, which noticed only because switching them off produced a
 * byte-identical frame.
 *
 * So each anchor is asserted to be present in the stock shader, and each patch
 * to change it. A missing anchor is now a failing unit test rather than a
 * feature that silently is not there.
 */

import { describe, expect, it } from "vitest";
import { ShaderLib } from "three";
import {
  NORMAL_MAP_ANCHOR,
  applyRotatedOrmChannels,
  applyTwoChannelNormals,
} from "../scene/actors/ActorMaterial";
import { FOG_APPLY_ANCHOR, applySurfaceFog } from "../scene/heightFog";
import { FLAME_FRAGMENT_ANCHOR } from "../scene/actors/FlameVolume";
import { REFLECTION_ANCHOR, applyReflectionRange, reflectionRangeUniforms, setReflectionsEnabled } from "../scene/reflectionRange";
import { SHADOW_LIGHT_ANCHOR, applySunShadow } from "../scene/shadows/SunShadow";
import { AO_ANCHOR, applyAmbientOcclusion } from "../scene/ssao/AmbientOcclusion";
import { ACTOR_UV_ANCHOR, SURFACE_VERTEX_ANCHOR, applyActorUv, applySurfaceVaryings, expandChunk } from "../scene/surfaceCommon";

/** A fresh copy of what three would hand `onBeforeCompile`. */
function stockShader(model: "standard" | "basic") {
  return {
    vertexShader: ShaderLib[model].vertexShader,
    fragmentShader: ShaderLib[model].fragmentShader,
    uniforms: {} as Record<string, { value: unknown }>,
  };
}

describe("shader patch anchors", () => {
  it("names lines that are in the unresolved shader, not in an expanded chunk", () => {
    const standard = stockShader("standard");
    const basic = stockShader("basic");
    expect(standard.vertexShader).toContain(SURFACE_VERTEX_ANCHOR);
    expect(basic.vertexShader).toContain(SURFACE_VERTEX_ANCHOR);
    expect(standard.fragmentShader).toContain(FOG_APPLY_ANCHOR);
    expect(basic.fragmentShader).toContain(FOG_APPLY_ANCHOR);
    // The mesh's own UV and the line the hazard volumes' ramp lands on. Both
    // are unlit-only in practice, but three writes them into both shaders.
    expect(basic.vertexShader).toContain(ACTOR_UV_ANCHOR);
    expect(basic.fragmentShader).toContain(FLAME_FRAGMENT_ANCHOR);
    // These two are lit-only: an unlit surface has neither indirect lighting to
    // occlude nor a sun to be shadowed by.
    expect(standard.fragmentShader).toContain(SHADOW_LIGHT_ANCHOR);
    expect(standard.fragmentShader).toContain(AO_ANCHOR);
    expect(standard.fragmentShader).toContain(REFLECTION_ANCHOR);
  });

  it("reaches the ones that are inside a chunk by expanding it first", () => {
    // The other half of the same bug, and the half that shipped: a patch whose
    // anchor is a line three writes rather than a line three's shader carries.
    // Asserting the anchor is *absent* from the stock source is the point --
    // if a future release inlines the chunk, the expansion becomes a no-op and
    // this test says so rather than leaving a second silent patch behind.
    const standard = stockShader("standard");
    expect(standard.fragmentShader).not.toContain(NORMAL_MAP_ANCHOR);
    expect(expandChunk(standard.fragmentShader, "normal_fragment_maps")).toContain(NORMAL_MAP_ANCHOR);
  });

  it("leaves a chunk it has already expanded alone", () => {
    const once = expandChunk(ShaderLib.standard.fragmentShader, "aomap_fragment");
    expect(expandChunk(once, "aomap_fragment")).toBe(once);
  });
});

describe("applyTwoChannelNormals", () => {
  it("reconstructs Z rather than reading it out of a channel BC5 does not store", () => {
    const patched = applyTwoChannelNormals(ShaderLib.standard.fragmentShader);
    expect(patched).toContain("mapN.z = sqrt( max( 1.0 - dot( mapN.xy, mapN.xy ), 0.0 ) );");
    // The stock line is what gives an unstored blue channel a Z of minus one,
    // which points every tangent normal into the surface it belongs to.
    expect(patched).not.toContain(NORMAL_MAP_ANCHOR);
    // The rest of the chunk has to survive the splice, or the surface loses its
    // object-space and bump branches with it.
    expect(patched).toContain("normal = normalize( tbn * mapN );");
    expect(patched).toContain("#ifdef USE_NORMALMAP_OBJECTSPACE");
  });
});

describe("applyRotatedOrmChannels", () => {
  it("rotates all three channels once", () => {
    const patched = applyRotatedOrmChannels(ShaderLib.standard.fragmentShader);
    expect(patched).toContain("roughnessFactor *= texelRoughness.r;");
    expect(patched).toContain("metalnessFactor *= texelMetalness.g;");
    expect(patched).toContain("texture2D( aoMap, vAoMapUv ).b");
    expect(patched).not.toContain("texture2D( aoMap, vAoMapUv ).r");
  });

  it("still lets the occlusion pass find its own anchor afterwards", () => {
    // Order matters here and did not use to: the ORM patch consumes
    // `#include <aomap_fragment>`, which is what the occlusion used to anchor
    // on. `ActorMaterial` runs them in this order on every RMO-packed surface.
    const shader = stockShader("standard");
    shader.fragmentShader = applyRotatedOrmChannels(shader.fragmentShader);
    applyAmbientOcclusion(shader);
    expect(shader.fragmentShader).toContain("reflectedLight.indirectDiffuse *= sceneAo;");
  });
});

describe("applySurfaceVaryings", () => {
  it("carries the world position through the batching matrix, not the model one", () => {
    const shader = stockShader("standard");
    applySurfaceVaryings(shader);
    expect(shader.vertexShader).toContain("vSurfaceWorld = ( modelMatrix * surfaceWorld ).xyz;");
    // Almost every surface in this map is one instance of a `BatchedMesh`, and
    // its real transform is in `batchingMatrix`; a world position computed from
    // `modelMatrix * position` alone puts every block at the origin.
    expect(shader.vertexShader).toContain("surfaceWorld = batchingMatrix * surfaceWorld;");
    expect(shader.fragmentShader).toContain("varying vec3 vSurfaceWorld;");
  });

  it("adds one varying however many patches ask for it", () => {
    const once = stockShader("standard");
    applySurfaceVaryings(once);
    const twice = stockShader("standard");
    applySurfaceVaryings(twice);
    applySurfaceVaryings(twice);
    expect(twice.vertexShader).toBe(once.vertexShader);
    expect(twice.fragmentShader).toBe(once.fragmentShader);
  });

  it("keeps out of three's own namespace", () => {
    // `vWorldPosition` is three's, declared in the standard shader under a
    // transmission guard and assigned wherever an environment map is bound. A
    // patch that borrowed the name compiled fine until the first material that
    // turned that guard on, and then redefined a varying.
    const shader = stockShader("standard");
    applySurfaceVaryings(shader);
    expect(shader.vertexShader).not.toContain("varying vec3 vWorldPosition;\nvarying");
  });
});

describe("applyActorUv", () => {
  it("carries the raw attribute rather than one of three's transformed UVs", () => {
    const shader = stockShader("basic");
    applyActorUv(shader);
    expect(shader.vertexShader).toContain("vActorUv = uv;");
    expect(shader.fragmentShader).toContain("varying vec2 vActorUv;");
    // The include it wraps has to survive, or every UV varying three publishes
    // stops being assigned and the surface loses its colour map.
    expect(shader.vertexShader).toContain(ACTOR_UV_ANCHOR);
  });

  it("adds one varying however many patches ask for it", () => {
    // Two patches want it -- the opacity mask and the hazard volumes -- and a
    // material can carry both. Two declarations of one varying is a link error.
    const once = stockShader("basic");
    applyActorUv(once);
    const twice = stockShader("basic");
    applyActorUv(twice);
    applyActorUv(twice);
    expect(twice.vertexShader).toBe(once.vertexShader);
    expect(twice.fragmentShader).toBe(once.fragmentShader);
  });
});

describe("applySunShadow", () => {
  it("dims the direct response and leaves the ambient to the occlusion", () => {
    const shader = stockShader("standard");
    applySurfaceVaryings(shader);
    applySunShadow(shader);
    expect(shader.fragmentShader).toContain("reflectedLight.directDiffuse *= sunShadowing;");
    expect(shader.fragmentShader).toContain("reflectedLight.directSpecular *= sunShadowing;");
    expect(shader.fragmentShader).toContain("uniform sampler2D sunShadowMap;");
    // The chunk it wraps has to survive: replacing the include with the patch
    // alone would delete every light in the scene.
    expect(shader.fragmentShader).toContain(SHADOW_LIGHT_ANCHOR);
  });
});

describe("applyAmbientOcclusion", () => {
  it("multiplies only the indirect terms", () => {
    const shader = stockShader("standard");
    applyAmbientOcclusion(shader);
    expect(shader.fragmentShader).toContain("reflectedLight.indirectDiffuse *= sceneAo;");
    expect(shader.fragmentShader).toContain("reflectedLight.indirectSpecular *= sceneAo;");
    expect(shader.fragmentShader).not.toContain("reflectedLight.directDiffuse *= sceneAo;");
    expect(shader.fragmentShader).not.toContain("nearFade");
    expect(shader.fragmentShader).toContain(AO_ANCHOR);
  });
});

describe("applyReflectionRange", () => {
  it("fades the environment radiance, not the accumulated specular", () => {
    const shader = stockShader("standard");
    applySurfaceVaryings(shader);
    applyReflectionRange(shader);
    expect(shader.fragmentShader).toContain("radiance = mix( radiance, irradiance * RECIPROCAL_PI, reflectionFade );");
    // `reflectedLight.indirectSpecular` is the environment *plus* the energy a
    // rough surface scatters more than once, and the second of those is
    // computed from the diffuse irradiance with the surface's own specular
    // colour. Scaling the sum faded each surface's own albedo along with the
    // reflection -- open grass lost green when the sky stopped reflecting.
    expect(shader.fragmentShader).not.toContain("reflectedLight.indirectSpecular *= mix(");
    // The direct half is the sun glinting off the surface, which is not a
    // reflection of the room and does not weaken with distance.
    expect(shader.fragmentShader).not.toContain("reflectedLight.directSpecular *= mix(");
    // The include it wraps has to survive, or the surface loses its environment
    // entirely rather than losing its reflection at distance.
    expect(shader.fragmentShader).toContain(REFLECTION_ANCHOR);
  });

  it("lands before the specular is assembled, and before the occlusion", () => {
    const shader = stockShader("standard");
    applySurfaceVaryings(shader);
    applyAmbientOcclusion(shader);
    applyReflectionRange(shader);
    const faded = shader.fragmentShader.indexOf("radiance = mix( radiance,");
    const assembled = shader.fragmentShader.indexOf("#include <lights_fragment_end>");
    const occluded = shader.fragmentShader.indexOf("reflectedLight.indirectSpecular *= sceneAo;");
    expect(faded).toBeGreaterThan(0);
    // `radiance` is consumed by `lights_fragment_end`, so the scale has to be
    // in between; the occlusion then multiplies whatever came out.
    expect(assembled).toBeGreaterThan(faded);
    expect(occluded).toBeGreaterThan(assembled);
  });

  it("switches off by collapsing the near band, not by widening the far one", () => {
    // The game's 屏幕空间反射 row is off by default, and off has to mean off at
    // *every* distance: a probe is at its most obviously wrong pressed right up
    // against a half-metallic wall, which is exactly where a near band that
    // survived the switch would leave it.
    setReflectionsEnabled(false);
    const near = reflectionRangeUniforms.reflectionNear.value;
    const far = reflectionRangeUniforms.reflectionFar.value;
    expect(near).toBe(0);
    // Any depth past the eye is already fully faded, so nothing is reflective.
    expect(far).toBeLessThan(0.01);
    expect(far).toBeGreaterThan(0);

    setReflectionsEnabled(true);
    expect(reflectionRangeUniforms.reflectionNear.value).toBeGreaterThan(0);
    expect(reflectionRangeUniforms.reflectionFar.value)
      .toBeGreaterThan(reflectionRangeUniforms.reflectionNear.value);
    // There is no floor to check: what the fade lands on is the ambient, so a
    // surface never loses light, only the image in it.
  });
});

describe("applySurfaceFog", () => {
  it("hazes the lit result rather than the base colour", () => {
    const shader = stockShader("standard");
    applySurfaceVaryings(shader);
    applySurfaceFog(shader);
    const applied = shader.fragmentShader.indexOf("gl_FragColor.rgb = mix( gl_FragColor.rgb, fogInscattering");
    expect(applied).toBeGreaterThan(0);
    // After the lighting, before the grading: hazing a base colour and then
    // lighting it puts the sun on top of the mist it is meant to be behind.
    expect(applied).toBeGreaterThan(shader.fragmentShader.indexOf("#include <lights_fragment_end>"));
    expect(shader.fragmentShader).toContain(FOG_APPLY_ANCHOR);
  });

  it("fades an additive surface instead of tinting it", () => {
    const shader = stockShader("basic");
    applySurfaceVaryings(shader);
    applySurfaceFog(shader, true);
    // A beam is only what it adds, so mixing haze into it would make the fog
    // itself glow wherever an effect happened to be drawn over it.
    expect(shader.fragmentShader).toContain("gl_FragColor.rgb *= 1.0 - fogOpacityOf(");
    expect(shader.fragmentShader).not.toContain("mix( gl_FragColor.rgb, fogInscattering");
  });
});
