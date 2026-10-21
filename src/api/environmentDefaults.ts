/**
 * Unreal's own post-process defaults, in the shape the environment baker
 * publishes.
 *
 * The baker is what resolves a level's overrides against these, so nothing in
 * the app should need them -- every preset arrives complete. They are here for
 * two narrower jobs: standing in when a preset somehow arrives without a chain,
 * and giving tests a starting point they can move one field of at a time, which
 * is the only way to tell what a field actually does to the picture.
 *
 * They are `FPostProcessSettings`' constructor values, and the film curve is
 * Unreal's ACES preset -- the one the shader's own comments name.
 */

// 中文：Unreal 默认后处理参数，供预设缺链时兜底和测试构造基线。
import type { EnvironmentGradingTerms, EnvironmentPostProcess } from "./contracts";

// 中文：一组中性调色参数，表示不做饱和、对比、伽马等偏移。
function neutralTerms(): EnvironmentGradingTerms {
  return {
    saturation: [1, 1, 1, 1],
    contrast: [1, 1, 1, 1],
    gamma: [1, 1, 1, 1],
    gain: [1, 1, 1, 1],
    offset: [0, 0, 0, 0],
  };
}

// 中文：返回一份完整的 Unreal 默认后处理链，每次调用都是新对象。
export function defaultPostProcess(): EnvironmentPostProcess {
  return {
    film: { slope: 0.88, toe: 0.55, shoulder: 0.26, blackClip: 0, whiteClip: 0.04 },
    grading: {
      ranges: {
        global: neutralTerms(),
        shadows: neutralTerms(),
        midtones: neutralTerms(),
        highlights: neutralTerms(),
      },
      shadowsMax: 0.09,
      highlightsMin: 0.5,
    },
    bloom: {
      intensity: 0.675,
      threshold: -1,
      sizeScale: 4,
      size1: 0.3, size2: 1, size3: 2, size4: 10, size5: 30, size6: 64,
      tint1: [0.3465, 0.3465, 0.3465, 1],
      tint2: [0.138, 0.138, 0.138, 1],
      tint3: [0.1176, 0.1176, 0.1176, 1],
      tint4: [0.066, 0.066, 0.066, 1],
      tint5: [0.066, 0.066, 0.066, 1],
      tint6: [0.061, 0.061, 0.061, 1],
    },
    exposure: { minBrightness: 0.03, maxBrightness: 8, bias: 0 },
    ambientOcclusion: {
      intensity: 0.5,
      staticFraction: 1,
      radius: 200,
      power: 2,
      fadeDistance: 8000,
      fadeRadius: 5000,
      quality: 50,
    },
    vignetteIntensity: 0.4,
    sceneFringeIntensity: 0,
    volumes: [],
  };
}
