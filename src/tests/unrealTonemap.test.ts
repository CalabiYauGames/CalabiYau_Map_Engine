/**
 * Unreal's tonemapper, checked against the two things that are true of it by
 * construction and against the one thing the game changed.
 *
 * The curve is solved rather than tabulated: `FilmSlope`, `FilmToe` and the
 * rest describe a shape, and the match points that splice its three segments
 * together are computed so that mid grey always comes out mid grey. That
 * invariant is what makes the whole thing testable without a reference image --
 * if the arithmetic is transcribed wrongly, 0.18 stops landing on 0.18 almost
 * immediately, and it is the first thing a wrong curve gets wrong.
 *
 * What the game's volumes actually change is the highlights: `FilmShoulder` 1
 * against ACES' 0.26 and `FilmWhiteClip` 1 against 0.04, which is a far longer
 * straight section and a much higher ceiling. So the second thing pinned here
 * is that its curve is the brighter of the two everywhere above mid grey, which
 * is the whole visible difference and the reason a viewer using three's own
 * presets could not look like the game.
 */

import { describe, expect, it } from "vitest";
import { defaultPostProcess } from "../api/environmentDefaults";
import {
  exposureScale,
  filmMatchPoints,
  filmToneMap,
  gradeColor,
  toneMappingChunk,
  unrealToneMap,
} from "../scene/unrealTonemap";

/** What every shipped `UGCMap_SkyRender_N` grades through. */
function gamePost() {
  const post = defaultPostProcess();
  post.film = { slope: 0.9, toe: 0.55, shoulder: 1, blackClip: 0, whiteClip: 1 };
  post.grading.ranges.global.contrast = [1.05, 1.05, 1.05, 1];
  post.exposure = { minBrightness: 1, maxBrightness: 1, bias: 0 };
  return post;
}

const grey = (value: number): [number, number, number] => [value, value, value];

describe("filmToneMap", () => {
  it("puts mid grey on mid grey, whatever the curve's shape", () => {
    for (const film of [defaultPostProcess().film, gamePost().film]) {
      const [r, g, b] = filmToneMap(grey(0.18), film);
      expect(r).toBeCloseTo(0.18, 6);
      // A neutral input stays neutral: both desaturations and the red modifier
      // are no-ops on it, so any drift here is a matrix transcribed wrongly.
      expect(g).toBeCloseTo(r, 12);
      expect(b).toBeCloseTo(r, 12);
    }
  });

  it("takes black to black and rises without ever falling", () => {
    const film = gamePost().film;
    expect(filmToneMap(grey(0), film)[0]).toBeCloseTo(0, 6);
    let previous = -1;
    for (const value of [0, 0.001, 0.01, 0.05, 0.18, 0.5, 1, 2, 4, 16, 64]) {
      const mapped = filmToneMap(grey(value), film)[0];
      expect(mapped).toBeGreaterThan(previous);
      previous = mapped;
    }
  });

  it("holds the game's highlights above the ACES preset's, which is the change", () => {
    const acesFilm = defaultPostProcess().film;
    const gameFilm = gamePost().film;
    for (const value of [0.5, 1, 2, 8]) {
      expect(filmToneMap(grey(value), gameFilm)[0]).toBeGreaterThan(filmToneMap(grey(value), acesFilm)[0]);
    }
    // ...and the two agree at the point both are pinned to.
    expect(filmToneMap(grey(0.18), gameFilm)[0]).toBeCloseTo(filmToneMap(grey(0.18), acesFilm)[0], 6);
  });

  it("solves the toe's match point rather than placing it on the straight run", () => {
    // The two branches of `filmMatchPoints` meet where the toe is short enough
    // that mid grey lands past it; either side of 0.8 the point has to move
    // continuously, which is what says the logistic solve is the right one.
    const base = gamePost().film;
    const below = filmMatchPoints({ ...base, toe: 0.799 }).toeMatch;
    const above = filmMatchPoints({ ...base, toe: 0.801 }).toeMatch;
    expect(Math.abs(above - below)).toBeLessThan(0.02);
  });
});

describe("gradeColor", () => {
  it("leaves mid grey alone under the 5% contrast every preset lifts", () => {
    const grading = gamePost().grading;
    // Contrast is a power about 0.18, so the pivot is a fixed point -- which is
    // why the game can lift it without the whole image changing exposure.
    const [r] = gradeColor(grey(0.18), grading);
    expect(r).toBeCloseTo(0.18, 6);
  });

  it("darkens below the pivot and brightens above it", () => {
    const grading = gamePost().grading;
    expect(gradeColor(grey(0.05), grading)[0]).toBeLessThan(0.05);
    expect(gradeColor(grey(0.6), grading)[0]).toBeGreaterThan(0.6);
  });

  it("is the identity when every term is left at its default", () => {
    const grading = defaultPostProcess().grading;
    for (const value of [0.02, 0.18, 0.9]) {
      expect(gradeColor(grey(value), grading)[0]).toBeCloseTo(value, 6);
    }
  });
});

describe("exposureScale", () => {
  it("reads pinned bounds as a locked exposure of exactly one", () => {
    expect(exposureScale(gamePost())).toBeCloseTo(1, 12);
  });

  it("grades a preset that asks for eye adaptation as the locked ones are", () => {
    // 晴天 leaves Unreal's 0.03..8 alone, and this viewer computes no histogram;
    // a scene luminance of one clamps into that range unchanged, so it lands on
    // the same exposure the other two skies pin themselves to rather than on an
    // invented adaptation.
    expect(exposureScale(defaultPostProcess())).toBeCloseTo(1, 12);
  });

  it("carries the bias in stops", () => {
    const post = gamePost();
    post.exposure.bias = 1;
    expect(exposureScale(post)).toBeCloseTo(2, 12);
    post.exposure.bias = -2;
    expect(exposureScale(post)).toBeCloseTo(0.25, 12);
  });
});

describe("unrealToneMap", () => {
  it("keeps a neutral grey neutral through the whole chain", () => {
    const [r, g, b] = unrealToneMap(grey(0.18), gamePost());
    expect(g).toBeCloseTo(r, 5);
    expect(b).toBeCloseTo(r, 5);
    // Mid grey survives grading and the curve, then comes back through the AP1
    // to sRGB matrix, so it lands on itself rather than on anything invented.
    expect(r).toBeCloseTo(0.18, 4);
  });

  it("never returns a negative channel, whatever is thrown at it", () => {
    for (const color of [[0, 0, 0], [4, 0, 0], [0, 12, 0.001], [30, 30, 30]] as [number, number, number][]) {
      for (const channel of unrealToneMap(color, gamePost())) expect(channel).toBeGreaterThanOrEqual(0);
    }
  });

  it("responds to exposure the way a stop does", () => {
    const post = gamePost();
    const dim = unrealToneMap(grey(0.18), post, 0.5)[0];
    const bright = unrealToneMap(grey(0.18), post, 2)[0];
    expect(dim).toBeLessThan(0.18);
    expect(bright).toBeGreaterThan(0.18);
  });
});

describe("toneMappingChunk", () => {
  it("writes the solved match points into the shader, not the raw parameters", () => {
    const post = gamePost();
    const { toeMatch, shoulderMatch } = filmMatchPoints(post.film);
    const chunk = toneMappingChunk(post);
    expect(chunk).toContain(toeMatch.toFixed(8));
    expect(chunk).toContain(shoulderMatch.toFixed(8));
    expect(chunk).toContain("vec3 unrealToneMap(");
  });

  it("folds each range's terms into the global set once, ahead of the shader", () => {
    const post = gamePost();
    // The global contrast multiplies every range's own, and doing that per
    // fragment would be five extra multiplies for a number that cannot change
    // between draws.
    expect(toneMappingChunk(post)).toContain("1.05000000");
  });
});
