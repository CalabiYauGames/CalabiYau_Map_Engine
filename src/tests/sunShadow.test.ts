/**
 * The sun's cascades, checked where a screenshot cannot reach.
 *
 * A shadow that is not there looks exactly like a shadow that falls outside the
 * frame, so the parts that can be computed are pinned here rather than judged:
 * where the splits land, that a point inside a cascade maps into that cascade's
 * own tile of the atlas, and that a level asking for no shadow gets none.
 *
 * The matrix is the interesting one. It composes four things -- the light's
 * view, its orthographic projection, the bias that takes normalised device
 * coordinates to texture coordinates, and the tile offset that puts one cascade
 * in one quarter of the atlas -- and any of the four being wrong produces a
 * lookup that lands somewhere plausible and shadows nothing.
 */

import { describe, expect, it } from "vitest";
import { Box3, PerspectiveCamera, Vector3, Vector4 } from "three";
import type { EnvironmentSunShadow } from "../api/contracts";
import { MAX_CASCADES, SunShadow } from "../scene/shadows/SunShadow";

/** 晴天's own setup: 91 metres over four cascades, packed towards the eye. */
function clearSky(): EnvironmentSunShadow {
  return {
    distance: 9142.857421875,
    cascades: 4,
    distributionExponent: 4,
    transitionFraction: 0.3,
    fadeoutFraction: 1,
    sourceAngle: 0.5,
    casts: true,
  };
}

/** The rotator every shipped sky gives its sun, as scene axes. */
const SUN_TRAVEL = new Vector3(0.6904, -0.643, 0.3318).normalize();

function viewer(): PerspectiveCamera {
  const camera = new PerspectiveCamera(58, 1.6, 0.01, 2500);
  camera.position.set(30, 20, 30);
  camera.lookAt(-10, 0, -10);
  camera.updateMatrixWorld(true);
  return camera;
}

describe("SunShadow.configure", () => {
  it("takes the level's cascade count and atlas resolution", () => {
    const shadow = new SunShadow();
    shadow.configure(clearSky(), 2048);
    expect(shadow.active).toBe(true);
    expect(shadow.uniforms.sunShadowCount.value).toBe(4);
    expect(shadow.uniforms.sunShadowStrength.value).toBe(1);
    expect(shadow.uniforms.sunShadowTransition.value).toBeCloseTo(0.3, 6);
    shadow.dispose();
  });

  it("draws nothing for a level whose light casts none, and says so", () => {
    const shadow = new SunShadow();
    shadow.configure({ ...clearSky(), casts: false }, 2048);
    expect(shadow.active).toBe(false);
    // Zero is what makes the patch safe in every material that carries it: the
    // shader returns one before it ever reads the atlas.
    expect(shadow.uniforms.sunShadowStrength.value).toBe(0);
    shadow.dispose();
  });

  it("draws nothing at all when the resolution is turned off", () => {
    const shadow = new SunShadow();
    shadow.configure(clearSky(), 0);
    expect(shadow.active).toBe(false);
    expect(shadow.uniforms.sunShadowStrength.value).toBe(0);
    shadow.dispose();
  });

  it("never asks for more cascades than the atlas holds", () => {
    const shadow = new SunShadow();
    shadow.configure({ ...clearSky(), cascades: 9 }, 1024);
    expect(shadow.uniforms.sunShadowCount.value).toBe(MAX_CASCADES);
    shadow.dispose();
  });
});

describe("SunShadow.update", () => {
  it("spaces the splits the way the level's exponent asks", () => {
    const shadow = new SunShadow();
    shadow.configure(clearSky(), 2048);
    shadow.update(viewer(), SUN_TRAVEL, new Box3(new Vector3(-64, 0, -64), new Vector3(0, 24, 0)));
    const splits = shadow.uniforms.sunShadowSplits.value;
    // 91.4 metres, each split at `(i/4)^4` of it: the last cascade covers two
    // thirds of the distance on its own, which is the point of an exponent.
    expect(splits[3]).toBeCloseTo(91.42857, 3);
    expect(splits[0]).toBeCloseTo(91.42857 * Math.pow(0.25, 4), 4);
    expect(splits[2]).toBeCloseTo(91.42857 * Math.pow(0.75, 4), 3);
    for (let index = 1; index < 4; index += 1) expect(splits[index]).toBeGreaterThan(splits[index - 1]);
    shadow.dispose();
  });

  it("maps a point inside a cascade into that cascade's own tile", () => {
    const shadow = new SunShadow();
    shadow.configure(clearSky(), 2048);
    const camera = viewer();
    shadow.update(camera, SUN_TRAVEL, new Box3(new Vector3(-64, 0, -64), new Vector3(0, 24, 0)));
    const matrices = shadow.uniforms.sunShadowMatrices.value;
    // The point the camera is looking at, which is inside every cascade that
    // reaches it -- and certainly inside the last.
    const target = new Vector4(-10, 0, -10, 1).applyMatrix4(matrices[3]);
    expect(target.x).toBeGreaterThan(0);
    expect(target.x).toBeLessThan(1);
    expect(target.y).toBeGreaterThan(0);
    expect(target.y).toBeLessThan(1);
    // Inside the light's own near and far planes, or the comparison is against
    // a depth the caster pass could never have written.
    expect(target.z).toBeGreaterThan(0);
    expect(target.z).toBeLessThan(1);
    shadow.dispose();
  });

  it("puts each cascade in a different quarter of the atlas", () => {
    const shadow = new SunShadow();
    shadow.configure(clearSky(), 2048);
    const camera = viewer();
    shadow.update(camera, SUN_TRAVEL, new Box3(new Vector3(-64, 0, -64), new Vector3(0, 24, 0)));
    const matrices = shadow.uniforms.sunShadowMatrices.value;
    const splits = shadow.uniforms.sunShadowSplits.value;
    const forward = camera.getWorldDirection(new Vector3());
    for (let index = 0; index < MAX_CASCADES; index += 1) {
      // A point just inside this cascade's own far split, straight ahead: it is
      // in the frustum slice the cascade was fitted to, so it has to land in
      // that cascade's tile and not in one of the other three.
      const inside = camera.position.clone().addScaledVector(forward, splits[index] * 0.9);
      const mapped = new Vector4(inside.x, inside.y, inside.z, 1).applyMatrix4(matrices[index]);
      const left = index % 2 === 0;
      const bottom = index < 2;
      expect(mapped.x > 0.5).toBe(!left);
      expect(mapped.y > 0.5).toBe(!bottom);
      expect(mapped.x).toBeGreaterThan(0);
      expect(mapped.x).toBeLessThan(1);
      expect(mapped.y).toBeGreaterThan(0);
      expect(mapped.y).toBeLessThan(1);
    }
    shadow.dispose();
  });

  it("looks along the light rather than at it", () => {
    const shadow = new SunShadow();
    shadow.configure(clearSky(), 2048);
    const camera = viewer();
    shadow.update(camera, SUN_TRAVEL, new Box3(new Vector3(-64, 0, -64), new Vector3(0, 24, 0)));
    const matrices = shadow.uniforms.sunShadowMatrices.value;
    // Two points on the same light ray, one further along it: the further one
    // has to be the deeper of the two, or every caster shadows the sky instead
    // of the ground.
    const near = new Vector4(-10, 8, -10, 1).applyMatrix4(matrices[3]);
    const far = new Vector4(-10, 8, -10, 1)
      .add(new Vector4(SUN_TRAVEL.x, SUN_TRAVEL.y, SUN_TRAVEL.z, 0).multiplyScalar(5))
      .applyMatrix4(matrices[3]);
    expect(far.z).toBeGreaterThan(near.z);
  });
});
