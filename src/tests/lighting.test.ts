/**
 * What colour the game rig's lights are, and what that is allowed to change.
 *
 * The rig lights the map with white light rather than with the colours the
 * levels state -- a warm sun at 4500K/3800K and a sky light at (199, 226, 255),
 * which together put a warm cast on every lit face and a cold one in every
 * shadow. What matters is that taking the hue out does not take the *brightness*
 * with it: an un-normalised colour temperature is a gain as well as a tint, and
 * that gain is a number the level really does state.
 */

import { describe, expect, it } from "vitest";
import { Color } from "three";
import { PROBE_FRAGMENT } from "../scene/environment";
import { LUMA, WHITE_LIGHT, skyAmbientColor, skyAmbientTint, sunColor } from "../scene/lighting";
import type { EnvironmentSkyPreset } from "../api/contracts";

const REC709 = (color: Color) => 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;

/** 晴天's own numbers, as the baker publishes them. */
function clearSky(): EnvironmentSkyPreset {
  return {
    sun: { color: [236, 251, 255], temperature: 4500, intensity: 3, rotation: [-39.99, -154.29, 36.27] },
    skyLight: { color: [199, 226, 255], intensity: 1, indirectIntensity: 5 },
  } as unknown as EnvironmentSkyPreset;
}

function isNeutral(color: Color): boolean {
  return Math.abs(color.r - color.g) < 1e-6 && Math.abs(color.g - color.b) < 1e-6;
}

describe("the game rig's light colour", () => {
  it("follows the flag, sun and sky alike", () => {
    // Measured against the game, the level's own colours are the closer match --
    // see `WHITE_LIGHT`. What has to hold either way is that the sun and the sky
    // agree with each other: a warm key over a neutralised ambient is a look
    // neither the level nor the choice to drop it ever asks for.
    const sky = clearSky();
    expect(isNeutral(sunColor(sky))).toBe(WHITE_LIGHT);
    expect(isNeutral(skyAmbientColor(sky))).toBe(WHITE_LIGHT);
    expect(isNeutral(skyAmbientTint(sky))).toBe(WHITE_LIGHT);
  });

  it.skipIf(!WHITE_LIGHT)("keeps each light's own brightness", () => {
    const sky = clearSky();
    // What the level states, before the hue is taken out: `LightColor` in sRGB
    // through the linear conversion, times `MakeFromColorTemperature(4500)`.
    const stated = new Color().setRGB(236 / 255, 251 / 255, 255 / 255, "srgb");
    // 4500K is a warm tint *and* about seven per cent down on white; if the hue
    // were simply replaced by white, that seven per cent would go with it and
    // the sun would get brighter for a reason no level asked for.
    expect(REC709(sunColor(sky))).toBeLessThan(REC709(stated));
    expect(REC709(sunColor(sky))).toBeGreaterThan(0.5 * REC709(stated));
    const skyStated = new Color().setRGB(199 / 255, 226 / 255, 255 / 255, "srgb");
    expect(REC709(skyAmbientColor(sky))).toBeCloseTo(REC709(skyStated), 6);
  });

  it.skipIf(!WHITE_LIGHT)("takes the colour out of the reflection too", () => {
    // The tint the radiance room is rebuilt through, and the same rule is
    // applied to the cooked probe in GLSL. Leaving this one coloured was tried
    // first, on the argument that a reflection is not a light -- but the map's
    // wall blocks are half metallic, so the reflection *is* most of the surface
    // and every wall kept exactly the cast the white light had just removed.
    expect(isNeutral(skyAmbientTint(clearSky()))).toBe(true);
  });

  it("keeps the probe's collapse available, which a tint cannot reach", () => {
    // The tint being neutral is not enough: what it multiplies is
    // T_HDR_venice_sunset, a real captured sunset, so a polished surface went
    // on returning orange under a neutral tint and a neutral light. Only the
    // luminance collapse in the probe's own shader takes that out.
    expect(PROBE_FRAGMENT).toContain(`vec3( ${LUMA[0]}, ${LUMA[1]}, ${LUMA[2]} )`);
    expect(PROBE_FRAGMENT).toContain("neutral");
  });

  it("falls back to the editor rig's own key when a preset ships no sun", () => {
    expect(sunColor(null).getHex()).toBe(0xfff4e2);
  });
});
