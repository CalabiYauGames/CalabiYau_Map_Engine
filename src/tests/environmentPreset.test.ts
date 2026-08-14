/**
 * What a sky or ground preset turns into, checked against the two things it is
 * derived from rather than against a picture.
 *
 * The interesting half is the sun. Its rotator is Unreal's, in Unreal's
 * left-handed frame, and it has to arrive in the scene pointing the same way it
 * does in the game -- which is not something a screenshot can settle, because
 * every one of the shipped presets ships the *same* rotator and only differs in
 * colour and intensity. So it is pinned here against the basis change every
 * actor transform already goes through, and against the one property a sun has
 * that is impossible to get accidentally right: it shines downwards.
 */

import { describe, expect, it } from "vitest";
import type { EnvironmentSkyPreset } from "../api/contracts";
import { defaultPostProcess } from "../api/environmentDefaults";
import { ueLocationToScene } from "../editor/transform";
import { footprintOf, gridForMapSize } from "../data/mapGrid";
import { sunDirection, surfaceRepeats, waterRepeats } from "../scene/environmentPreset";
import { sanitizeEnvironmentPreview, DEFAULT_ENVIRONMENT_PREVIEW } from "../tools/mapSettings";

/** The rotator every shipped `UGCMap_SkyRender_N` gives its `LightSource`. */
const SHIPPED_SUN: [number, number, number] = [-39.99, -154.29, 36.274993896484375];

function sky(index: number, intensity: number): EnvironmentSkyPreset {
  return {
    index,
    level: `UGCMap_SkyRender_${index}`,
    material: "",
    panorama: "",
    tint: [1, 1, 1],
    gradient: { zenith: [0, 0, 0], horizon: [1, 1, 1], falloff: 3 },
    sun: {
      rotation: SHIPPED_SUN,
      color: [236, 251, 255],
      intensity,
      temperature: null,
      shadow: {
        distance: 9142.857421875,
        cascades: 4,
        distributionExponent: 4,
        transitionFraction: 0.3,
        fadeoutFraction: 1,
        sourceAngle: 0.5,
        casts: true,
      },
    },
    skyLight: null,
    fog: null,
    postProcess: defaultPostProcess(),
  };
}

describe("sunDirection", () => {
  it("agrees with the basis change every actor location goes through", () => {
    const [pitch, yaw] = SHIPPED_SUN;
    const radians = Math.PI / 180;
    // Unreal's forward vector, in Unreal's own axes, then carried across by the
    // editor's own converter -- which is metres per centimetre, so the length
    // changes and the direction must not.
    const forward = [
      Math.cos(pitch * radians) * Math.cos(yaw * radians),
      Math.cos(pitch * radians) * Math.sin(yaw * radians),
      Math.sin(pitch * radians),
    ];
    const expected = ueLocationToScene(forward.map((axis) => axis * 100));
    const actual = sunDirection(SHIPPED_SUN);
    for (let axis = 0; axis < 3; axis += 1) expect(actual[axis]).toBeCloseTo(expected[axis], 12);
  });

  it("points the shipped sun downwards, from over the far corner of the map", () => {
    const direction = sunDirection(SHIPPED_SUN);
    // Light travels down, so a directional light stands above: pitched below the
    // horizon in Unreal has to mean a negative Y here.
    expect(direction[1]).toBeLessThan(0);
    expect(Math.hypot(...direction)).toBeCloseTo(1, 12);
    // The map runs negative along both horizontal axes, so a sun standing at
    // the negation of this lands over it rather than behind the camera.
    expect(-direction[0]).toBeLessThan(0);
    expect(-direction[2]).toBeLessThan(0);
  });

  it("ignores roll, which spins a light about its own beam", () => {
    const [pitch, yaw, roll] = SHIPPED_SUN;
    expect(sunDirection([pitch, yaw, roll])).toEqual(sunDirection([pitch, yaw, roll + 90]));
  });
});

describe("footprintOf", () => {
  it("covers exactly the cells that can be built on", () => {
    for (const mapSize of [0, 1, 2, 3]) {
      const grid = gridForMapSize(mapSize);
      const rect = footprintOf(grid);
      expect(rect.width).toBe(grid.x);
      expect(rect.depth).toBe(grid.y);
      // Cell (cx, cy) spans x in [-(cx+1), -cx] and z in [-(cy+1), -cy], so a
      // grid of N cells reaches from -N to 0 and is centred at -N/2. Straddling
      // the origin instead -- which is what a fixed helper grid used to do --
      // marks one quadrant of a 256-cell map and misses the other three.
      expect(rect.centerX - rect.width / 2).toBe(-grid.x);
      expect(rect.centerX + rect.width / 2).toBe(0);
      expect(rect.centerZ - rect.depth / 2).toBe(-grid.y);
      expect(rect.centerZ + rect.depth / 2).toBe(0);
    }
  });

  it("grows with the map, so the biggest footprint is not marked as the default one", () => {
    expect(footprintOf(gridForMapSize(3)).width).toBe(256);
    expect(footprintOf(gridForMapSize(0)).width).toBe(64);
  });
});

describe("surfaceRepeats", () => {
  it("keeps the grass the same size whatever the map's is", () => {
    // `DiffusUV` is metres per repeat. Read as a repeat count over the whole
    // footprint -- which is what this was -- a 128 m map stretched a 512-pixel
    // texture across 32 metres, eight texels to the metre, and the ground came
    // out as flat colour: no blade, no stone, nothing at the scale a block is.
    const small = surfaceRepeats(footprintOf(gridForMapSize(0)), [4, 4]);
    const large = surfaceRepeats(footprintOf(gridForMapSize(3)), [4, 4]);
    expect(small).toEqual([16, 16]);
    expect(large).toEqual([64, 64]);
    // Which is the same thing the water was already doing with the same number.
    expect(large).toEqual(waterRepeats(footprintOf(gridForMapSize(3)), 4));
  });

  it("takes the two axes separately, for a map that is not square", () => {
    const oblong = { centerX: 0, centerZ: 0, width: 64, depth: 128 };
    expect(surfaceRepeats(oblong, [4, 8])).toEqual([16, 16]);
  });

  it("refuses to collapse the map to one texel on a zero tile", () => {
    expect(surfaceRepeats(footprintOf(gridForMapSize(2)), [0, 0])).toEqual([128, 128]);
  });
});

describe("waterRepeats", () => {
  it("keeps the caustics at the size the material states, whatever the map's is", () => {
    const small = waterRepeats(footprintOf(gridForMapSize(0)), 4);
    const large = waterRepeats(footprintOf(gridForMapSize(3)), 4);
    expect(small).toEqual([16, 16]);
    expect(large).toEqual([64, 64]);
  });

  it("refuses to collapse the map to one texel on a zero tile", () => {
    expect(waterRepeats(footprintOf(gridForMapSize(2)), 0)).toEqual([128, 128]);
  });
});

describe("sanitizeEnvironmentPreview", () => {
  it("draws the world for anything that is not a boolean", () => {
    // Up by default, which is the whole of the answer to "what does this map
    // look like": the game always has a sky and a ground, and its own renderer
    // is what this viewer is for.
    expect(DEFAULT_ENVIRONMENT_PREVIEW).toEqual({ world: true });
    expect(sanitizeEnvironmentPreview(null)).toEqual(DEFAULT_ENVIRONMENT_PREVIEW);
    expect(sanitizeEnvironmentPreview({ world: "yes" })).toEqual(DEFAULT_ENVIRONMENT_PREVIEW);
  });

  it("carries a stored switch through", () => {
    expect(sanitizeEnvironmentPreview({ world: false })).toEqual({ world: false });
    expect(sanitizeEnvironmentPreview({ world: true })).toEqual({ world: true });
  });

  it("reads a store written while there were still two switches", () => {
    // Either half being up meant that session wanted to see the world; both
    // down meant it did not, and that is a preference worth keeping.
    expect(sanitizeEnvironmentPreview({ sky: true, ground: false })).toEqual({ world: true });
    expect(sanitizeEnvironmentPreview({ sky: false, ground: false })).toEqual({ world: false });
  });
});
