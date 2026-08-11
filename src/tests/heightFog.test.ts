/**
 * Unreal's height fog, pinned against the levels that configure it.
 *
 * The model is not this viewer's, so what these check is that it was carried
 * across correctly: the unit conversions, the limit the integral takes for a
 * horizontal ray, and the closed form the sky uses. Every input below is a
 * number a shipped `UGCMap_SkyRender_N` states.
 */

import { describe, expect, it } from "vitest";
import type { EnvironmentFog } from "../api/contracts";
import { fogOpacity, sceneFogFrom, skyFogOpacity } from "../scene/heightFog";

/** 黄昏, the densest of the three, and the one with a second layer 107 m up. */
const DUSK: EnvironmentFog = {
  inscattering: [0.6979, 0.3097, 0.2330],
  density: 0.005,
  heightFalloff: 0.457829,
  height: 4235,
  startDistance: 4142.85,
  maxOpacity: 0.8,
  second: { density: 0.005, heightFalloff: 0.09619, heightOffset: 10780.55 },
};

/** 乌云, whose single layer is four times thinner and far flatter. */
const OVERCAST: EnvironmentFog = {
  inscattering: [0.2961, 0.3564, 0.4179],
  density: 0.000476,
  heightFalloff: 0.020038,
  height: 4235,
  startDistance: 4142.85,
  maxOpacity: 0.8,
  second: null,
};

describe("sceneFogFrom", () => {
  it("carries Unreal's rates per thousand units into rates per metre", () => {
    const fog = sceneFogFrom(DUSK);
    // A world unit is a centimetre and the rates are quoted per thousand of
    // them, so a rate per metre is a tenth of the published number. Get this
    // wrong by the factor of a thousand and the map is either solid fog at arm's
    // length or perfectly clear from orbit.
    expect(fog.layers[0].density).toBeCloseTo(0.0005, 12);
    expect(fog.layers[0].heightFalloff).toBeCloseTo(0.0457829, 12);
  });

  it("puts the heights and distances in metres", () => {
    const fog = sceneFogFrom(DUSK);
    expect(fog.layers[0].height).toBeCloseTo(42.35, 12);
    // The level says 41.4 m; `FOG_NEAREST_START` holds the haze off until 150,
    // which is a stated departure -- see the constant for why a UGC map needs it.
    expect(fog.startDistance).toBeCloseTo(150, 12);
  });

  it("offsets the second layer from the first rather than from the ground", () => {
    // `FogHeightOffset` is relative to the component, which is already 42 m up.
    expect(sceneFogFrom(DUSK).layers[1].height).toBeCloseTo(42.35 + 107.8055, 6);
  });

  it("drops a second layer with no density in it", () => {
    expect(sceneFogFrom(OVERCAST).layers).toHaveLength(1);
    expect(sceneFogFrom({ ...DUSK, second: { density: 0, heightFalloff: 1, heightOffset: 0 } }).layers).toHaveLength(1);
  });
});

describe("fogOpacity", () => {
  const fog = sceneFogFrom(DUSK);

  it("leaves everything inside the start distance completely clear", () => {
    // A hundred and fifty metres, which is most of any map: what is being built
    // has to stay untouched. On a wall of near-black dyed blocks there is no lit
    // surface for the haze to tint, so it *is* the surface, and the level's own
    // 41 m put dark orange over a builder's own black at every useful range.
    expect(fogOpacity(fog, [0, 0, 0], [0, 0, -100])).toBe(0);
    expect(fogOpacity(fog, [0, 0, 0], [0, 0, -150])).toBe(0);
    expect(fogOpacity(fog, [0, 0, 0], [0, 0, -160])).toBeGreaterThan(0);
  });

  it("thickens with distance, and never past the level's own ceiling", () => {
    const near = fogOpacity(fog, [0, 0, 0], [0, 0, -100]);
    const far = fogOpacity(fog, [0, 0, 0], [0, 0, -400]);
    expect(far).toBeGreaterThan(near);
    expect(fogOpacity(fog, [0, 0, 0], [0, 0, -100000])).toBeCloseTo(DUSK.maxOpacity, 6);
  });

  it("thins as the camera climbs out of it", () => {
    const low = fogOpacity(fog, [0, 0, 0], [0, 0, -200]);
    const high = fogOpacity(fog, [0, 300, 0], [0, 300, -200]);
    expect(high).toBeLessThan(low);
  });

  it("is continuous across the horizontal ray the closed form cannot take", () => {
    // The quotient `(1 - 2^-x) / x` divides by zero at exactly level, which is
    // the commonest ray of all; Unreal swaps in its limit of ln 2 near there.
    const level = fogOpacity(fog, [0, 0, 0], [0, 0, -200]);
    const barelyUp = fogOpacity(fog, [0, 0.001, 0], [0, 0.002, -200]);
    const barelyDown = fogOpacity(fog, [0, 0.002, 0], [0, 0.001, -200]);
    expect(barelyUp).toBeCloseTo(level, 4);
    expect(barelyDown).toBeCloseTo(level, 4);
  });
});

describe("skyFogOpacity", () => {
  const dusk = sceneFogFrom(DUSK);
  const overcast = sceneFogFrom(OVERCAST);

  it("makes the horizon solid haze", () => {
    // A level ray never leaves the fog, so its integral does not converge --
    // which is the horizon band every Unreal sky has.
    expect(skyFogOpacity(dusk, 0, 0)).toBeCloseTo(DUSK.maxOpacity, 12);
    expect(skyFogOpacity(dusk, 0, -0.5)).toBeCloseTo(DUSK.maxOpacity, 12);
  });

  it("clears as the ray climbs", () => {
    const low = skyFogOpacity(dusk, 0, 0.05);
    const mid = skyFogOpacity(dusk, 0, 0.4);
    const zenith = skyFogOpacity(dusk, 0, 1);
    expect(low).toBeGreaterThan(mid);
    expect(mid).toBeGreaterThan(zenith);
    expect(zenith).toBeLessThan(0.2);
  });

  it("hazes a dusk sky harder than an overcast one, as the levels ask", () => {
    // The three presets are told apart mostly by this: 黄昏 is ten times the
    // density of 乌云, and both cap at the same opacity.
    expect(skyFogOpacity(dusk, 0, 0.3)).toBeGreaterThan(skyFogOpacity(overcast, 0, 0.3));
  });

  it("agrees with the finite form taken far enough out", () => {
    // The sky's closed form is the limit of the ray integral, so a very long
    // ray in the same direction has to arrive at the same answer.
    const rise = 0.3;
    const far = 4_000_000;
    const finite = fogOpacity(dusk, [0, 0, 0], [0, rise * far, -Math.sqrt(1 - rise * rise) * far]);
    expect(finite).toBeCloseTo(skyFogOpacity(dusk, 0, rise), 6);
  });
});

describe("the start distance, on a ray that climbs", () => {
  it("starts the integral where the clear head ends, not at the camera", () => {
    const dusk = sceneFogFrom(DUSK);
    // Straight up, so the whole of the clear head is climb. Taking it off the
    // ray's length while leaving the density at the camera's own height fogs a
    // steep ray as though it had begun forty metres lower than it did, which is
    // what made the dusk sky read as one flat sheet of orange rather than as a
    // haze along the horizon.
    const zenith = skyFogOpacity(dusk, 2, 1);
    expect(zenith).toBeLessThan(0.05);
    expect(zenith).toBeGreaterThan(0.02);
    // The horizon is untouched: a level ray never climbs out of anything.
    expect(skyFogOpacity(dusk, 2, 0.0001)).toBeCloseTo(dusk.maxOpacity, 6);
  });

  it("leaves a level ray exactly where it was", () => {
    // Nothing to climb out of, so the head factor is one and the finite form
    // has to be unchanged -- this is the case the surface fog is judged on and
    // it must not have moved.
    const dusk = sceneFogFrom(DUSK);
    const level = fogOpacity(dusk, [0, 2, 0], [0, 2, -200]);
    expect(level).toBeCloseTo(0.0727, 3);
  });

  it("fogs a climbing surface less than a level one at the same range", () => {
    const dusk = sceneFogFrom(DUSK);
    const range = 300;
    const rise = Math.sin(Math.PI / 4);
    const flat = fogOpacity(dusk, [0, 2, 0], [0, 2, -range]);
    const climbing = fogOpacity(dusk, [0, 2, 0], [0, 2 + rise * range, -rise * range]);
    expect(climbing).toBeLessThan(flat);
  });

  it("agrees with the overcast level, whose single layer is nearly flat", () => {
    // 乌云's one layer is twenty times flatter than 黄昏's, so climbing out of
    // it buys far less: the head factor is 2^(-0.002 * 41), a couple of per
    // cent, against the quarter it takes off the dusk zenith.
    const overcast = sceneFogFrom(OVERCAST);
    expect(skyFogOpacity(overcast, 2, 1)).toBeCloseTo(0.0140, 3);
  });
});
