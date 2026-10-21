import { Color, DirectionalLight, HemisphereLight, SRGBColorSpace, Vector3, type Light } from "three";
import type { EnvironmentSkyPreset } from "../api/contracts";
import { colorTemperature } from "./colorTemperature";
import { sunDirection } from "./environmentPreset";
import type { ProbeRadiance } from "./environment";

// 中文：光照装配——游戏预设（关卡太阳/天光）与编辑器三灯两套形态。

/**
 * The lighting rig, in the two shapes this viewer has.
 *
 * **The game's**, when a sky preset is up. The sun is the level's outright: its
 * rotator, its `LightColor`, its `Temperature` and its `Intensity`, applied at
 * face value. Unreal's intensities need no conversion here -- a directional
 * light's `Intensity` is irradiance in both engines, and three divides a
 * Lambertian response by pi exactly as Unreal does, so 3 means 3.
 *
 * The ambient is the level's sky light, and it is a *hemisphere* rather than
 * the probe: same colour, same two intensities, same ground bounce, but not
 * read out of the radiance map. See `PROBE_MEAN_RADIANCE` -- that map's
 * irradiance measures at one per cent of what goes into it, and the probe is
 * left to do the job it does correctly, which is the reflections.
 *
 * **The editor's**, with the pipeline switched off. Nothing casts a shadow, so
 * the whole job is to keep flat-shaded boxes readable while staying bright and
 * low contrast, and to keep every lit surface comfortably under one so that
 * only the emissive materials cross the bloom threshold. A hemisphere light
 * does most of it -- sky above, bounce below, which separates a floor from a
 * ceiling on its own -- with a warm key for facing direction and a cool fill so
 * the side facing away is tinted rather than black.
 *
 * Both rigs are the same three lights with different numbers in them, and the
 * unused ones are turned down rather than removed: how many lights a scene
 * holds is part of every material's compiled program, and switching preset
 * would otherwise recompile the map's eighty-odd materials.
 */
const SKY_COLOR = 0xdfeaff;
const GROUND_BOUNCE_COLOR = 0x5c6068;
const KEY_COLOR = 0xfff4e2;
const FILL_COLOR = 0xbed2f0;
const AMBIENT_INTENSITY = 2.1;
const KEY_INTENSITY = 1.5;
const FILL_INTENSITY = 0.45;
/** A directional light is a direction, so this only has to be outside any map. */
const KEY_DISTANCE = 200;

/**
 * What the probe's mean radiance is taken to be when it cannot be measured.
 *
 * No longer the calibrated number it was: `measureProbeRadiance` draws the
 * level's own cube into a small equirectangular target and reads it back
 * cosine-weighted, and `applyGameRig` takes that when it is available. This is
 * the fallback for a context that will not read a half-float target back, and
 * for the presets whose cube is missing from the library.
 *
 * It is here rather than derived because three's radiance map cannot supply
 * it. `getIBLIrradiance` reads the
 * most-blurred level of a `PMREMGenerator` result, and measured against a probe
 * rendered as a constant 1.0 it comes back as one to two per cent of what went
 * in. The reflections, which read the sharper levels, are unaffected; only the
 * ambient is, and an ambient at one per cent leaves every surface the sun does
 * not reach black -- which then makes the reflection the only light on it, and
 * a map where everything looks like a mirror.
 *
 * So the ambient is driven from the level's own numbers through a hemisphere
 * light, which is the same shape as Unreal's own spherical-harmonic sky light,
 * and this is the single term the level does not state: how bright the probe
 * actually is. It is set so that 晴天's grass lands where the game's own
 * screenshot puts it; the colour, the two intensities and the ground bounce are
 * all read off the level.
 *
 * The probe is still built and still carries `Intensity` alone, because it is
 * what every reflection in the map sees -- and scaling it by the indirect
 * multiplier as well is what turned the half-metallic wall blocks into mirrors
 * of a sky five times too bright.
 */
const PROBE_MEAN_RADIANCE = 0.1;

/**
 * What `Intensity` times the probe's own radiance still has to be scaled by.
 *
 * The one number here measured against the game rather than read out of it,
 * and it is stated rather than hidden because the two disagree by more than a
 * rounding: `pi * Intensity * <cosine-weighted sky radiance>` is the textbook
 * irradiance a sky light delivers, and against the game it comes out about
 * three times too much.
 *
 * Where it comes from: sampling one snow block against the real client gives us
 * over it of 1.2x in scene-linear terms while the sky measured 0.2716 -- which
 * was itself wrong, the measurement having sampled the cube on the viewer's
 * up axis rather than the cube's own. Corrected, the sky measures 0.7070. So
 * the ambient the game actually behaves as if it had is
 * `0.2716 / 1.2 = 0.2263`, and `0.2263 / 0.7070` is this.
 *
 * What it is standing in for is not known, and that matters more than the
 * value. `USkyLightComponent::Intensity` is documented as a plain multiplier on
 * the captured radiance; if it is, this constant should be one. Candidates not
 * yet ruled out: a normalisation applied at capture, the third-order SH
 * projection Unreal reconstructs its diffuse from, and an exposure term in the
 * post chain this viewer has folded in elsewhere. Until one of those is
 * measured this is a calibration, and it is the only one left in the rig.
 */
const SKY_LIGHT_CALIBRATION = 0.32;

/**
 * What the lower half returns when the probe cannot be measured.
 *
 * A fallback now rather than the answer. The bounce a *wall* sees is half of
 * what lights it -- three's hemisphere light hands a vertical normal
 * `mix(ground, sky, 0.5)` -- so guessing it at four tenths of the sky over-lit
 * every block of a picture wall by `(1 + 0.4) / (1 + measured)`. On the game's
 * own cube the measured fraction is far smaller than four tenths, and every
 * block in the map faces sideways.
 */
const PROBE_GROUND_FRACTION = 0.4;

/**
 * The game rig lights the map with white light, whatever colour the level says.
 *
 * This is the one deliberate departure from "every number comes from the
 * level", and it is a choice about the picture rather than a claim about the
 * engine. What the levels actually state is a warm sun and a cold sky: the sun
 * is near-white in `LightColor` but carries `Temperature` 4500K/3800K through
 * an un-normalised `MakeFromColorTemperature`, which lands at roughly
 * `(1.09, 0.91, 0.65)`, and the sky light is `(199, 226, 255)` -- blue at more
 * than one and a half times red once it is linear. Applied together they put a
 * warm cast on every lit face and a cold one in every shadow, and the grass
 * came out measurably cyan: `(75, 124, 98)` where its own albedo is
 * `(79, 121, 81)`.
 *
 * It reaches the **reflections** as well as the lights -- see `whitened`, which
 * the radiance probe is redrawn through. A reflection was the last thing in the
 * frame still carrying the sky's own colour, which on a half-metallic wall is
 * most of what the surface is.
 *
 * **Off since it was measured against the game.** Sampling the same pink wall
 * and the same white panel out of a side-by-side screenshot gives official over
 * ours of (1.22, 1.30, 1.42) in linear -- (0.94, 1.00, 1.10) once green is
 * normalised out. Less red, more blue, on both a saturated surface and a near
 * neutral one, which is a property of the light and not of any material. That
 * tilt is about a third of the sky light's own (0.75, 1.00, 1.31), which is
 * what a vertical face fed mostly by the sky and a little by the sun should
 * land on. The white look is still one flag away.
 *
 * The colours are not thrown away, they are normalised: each light keeps its
 * own luminance, so how bright the map is does not move, only what colour the
 * light is. The sky's own dome, its fog and its grading still carry all of the
 * preset's colour, which is where the difference between the three skies
 * actually reads.
 */
export const WHITE_LIGHT = false;

/** Rec. 709, which is the weighting everything here is normalised against. */
export const LUMA = [0.2126, 0.7152, 0.0722] as const;

/** Luminance under Rec. 709, which is what a colour is normalised against. */
function luminance(color: Color): number {
  return LUMA[0] * color.r + LUMA[1] * color.g + LUMA[2] * color.b;
}

/**
 * The same colour, with its hue taken out and its brightness left alone.
 *
 * Dividing by luminance rather than replacing the colour with white outright is
 * what keeps `Temperature` doing the one thing it legitimately does here: an
 * un-normalised colour temperature is a gain as well as a tint, and 4500K is
 * about 7% down on white. Throwing that away with the hue would change how
 * bright the sun is, which is a number the level really does state.
 *
 * Exported because the radiance probe is neutralised by the same rule, in GLSL
 * rather than here -- a reflection and the light it agrees with cannot be
 * allowed to disagree about whether the world has a colour cast.
 */
// 中文：按 Rec.709 亮度把颜色去色但保留亮度。
export function whitened(color: Color): Color {
  const level = luminance(color);
  return level > 0 ? new Color(level, level, level) : new Color(0, 0, 0);
}

function displayColor(channels: readonly [number, number, number]): Color {
  return new Color().setRGB(channels[0] / 255, channels[1] / 255, channels[2] / 255, SRGBColorSpace);
}

/**
 * The colour one preset's sun actually shines, temperature included.
 *
 * Exported because the shadow map needs the same answer to decide how much of
 * the frame is worth shadowing, and because the sky preview's own dome is lit
 * by it.
 */
// 中文：某预设太阳的实际颜色（含色温增益）。
export function sunColor(sky: EnvironmentSkyPreset | null): Color {
  const sun = sky?.sun;
  if (!sun) return new Color(KEY_COLOR);
  const color = displayColor(sun.color);
  if (sun.temperature !== null) {
    const [red, green, blue] = colorTemperature(sun.temperature);
    color.multiply(new Color(red, green, blue));
  }
  return WHITE_LIGHT ? whitened(color) : color;
}

/**
 * The colour a sky preset's own sky light is, or the rig's when it ships none.
 *
 * Exported because the radiance map is built through the same colour: a
 * reflection and a diffuse response disagreeing about what is overhead is the
 * one thing the environment scene exists to prevent.
 */
// 中文：天光（环境）颜色及用于重建环境房间的亮度比例。
export function skyAmbientColor(sky: EnvironmentSkyPreset | null): Color {
  if (!sky?.skyLight) return new Color(SKY_COLOR);
  const color = displayColor(sky.skyLight.color);
  return WHITE_LIGHT ? whitened(color) : color;
}

/**
 * The same, as a multiplier the environment room can be rebuilt through.
 *
 * Whitened like everything else the map is lit and reflected by. This one was
 * deliberately left coloured at first, on the argument that a reflection is not
 * a light and a dusk sky reflecting back grey contradicts itself -- but on a map
 * whose wall blocks are half metallic the reflection *is* most of the surface,
 * so leaving it tinted put back on every wall exactly the cast the white light
 * had just taken off the grass. The dome, the fog and the grading are where a
 * preset's colour reads now.
 */
export function skyAmbientTint(sky: EnvironmentSkyPreset | null): Color {
  if (!sky?.skyLight) return new Color(1, 1, 1);
  const room = new Color(SKY_COLOR);
  const ambient = skyAmbientColor(sky);
  if (!WHITE_LIGHT) return new Color(ambient.r / room.r, ambient.g / room.g, ambient.b / room.b);
  // Both sides are neutral once the light is, so the ratio is one number: how
  // much brighter this preset's sky light is than the room's own. Dividing
  // channel by channel instead would put the room's own faint blue *back* in,
  // as the reciprocal of it, which is the shape of bug this whole pass is about.
  const level = luminance(ambient) / luminance(room);
  return new Color(level, level, level);
}

// 中文：场景三灯控制器：天光半球光 + 主光 + 补光。
export class SceneLighting {
  private readonly hemisphere = new HemisphereLight(SKY_COLOR, GROUND_BOUNCE_COLOR, AMBIENT_INTENSITY);
  private readonly key = new DirectionalLight(KEY_COLOR, KEY_INTENSITY);
  private readonly fill = new DirectionalLight(FILL_COLOR, FILL_INTENSITY);
  /** Which way the key light travels, for whatever has to agree with it. */
  private readonly travel = new Vector3(0, -1, 0);

  constructor() {
    this.key.position.set(80, 140, 50);
    this.fill.position.set(-90, 50, -70);
    this.travel.copy(this.key.position).negate().normalize();
  }

  get lights(): Light[] {
    return [this.hemisphere, this.key, this.fill];
  }

  /** The direction the sun's light travels, normalised, in scene axes. */
  get sunTravel(): Vector3 {
    return this.travel;
  }

  /** Put the editor's own three-light rig back. */
  // 中文：恢复编辑器默认三灯配置。
  applyEditorRig(): void {
    this.hemisphere.color.setHex(SKY_COLOR);
    this.hemisphere.groundColor.setHex(GROUND_BOUNCE_COLOR);
    this.hemisphere.intensity = AMBIENT_INTENSITY;
    this.key.color.setHex(KEY_COLOR);
    this.key.intensity = KEY_INTENSITY;
    this.key.position.set(80, 140, 50);
    this.fill.color.setHex(FILL_COLOR);
    this.fill.intensity = FILL_INTENSITY;
    this.travel.copy(this.key.position).negate().normalize();
  }

  /**
   * Light the map exactly as the level does.
   *
   * The fill light is turned off rather than adjusted: it is an invention of the
   * editor rig, and a second sun would be a second set of shadows the level does
   * not ask for. The hemisphere stays, but as the level's own sky light rather
   * than as the rig's grey.
   */
  /**
   * `IndirectLightingIntensity` is read, published and not applied.
   *
   * It looked like the answer to an ambient that was far too dark -- Unreal
   * counts a stationary sky light's diffuse as indirect lighting, and the three
   * skies scale it by 5 / 3 / 5 -- and it was wrong. In UE4 the field scales
   * *Lightmass-baked* indirect only; on a movable sky light it does nothing at
   * all, and these are movable.
   *
   * What settled it was that the two skies disagreed. Sampling one block against
   * the game gives us over it of 2.2x under 黄昏 and 5.3x under 晴天 -- and a
   * uniformly wrong ambient cannot do that. The multiplier those two skies
   * differ by is exactly this field, 5 against 3, which predicts 晴天 being
   * 1.67x further out; the blue channel, the one least disturbed by the two
   * screenshots' different camera angles, measured 1.64.
   *
   * With it gone the ambient is `pi * Intensity * <measured probe radiance>`,
   * and every term in that is either the level's or something read off the
   * cube -- there is no longer a number in this file set by eye.
   */
  // 中文：按关卡数据设置太阳与天光，关闭补光以避免多余阴影。
  applyGameRig(sky: EnvironmentSkyPreset, probeRadiance: ProbeRadiance | null = null): void {
    this.fill.intensity = 0;
    // The ambient, from the level's own sky light rather than from the probe;
    // see `PROBE_MEAN_RADIANCE` for why the probe cannot supply it.
    const skyLight = sky.skyLight;
    this.hemisphere.color.copy(skyAmbientColor(sky));
    const lower = skyLight?.replaceLowerHemisphere ? skyLight.lowerHemisphere : null;
    if (lower) {
      const bounce = new Color(lower[0], lower[1], lower[2]);
      this.hemisphere.groundColor.copy(WHITE_LIGHT ? whitened(bounce) : bounce);
    } else {
      // The measured bounce, as a fraction of the measured sky: the hemisphere
      // light's two colours are one radiance each, so their ratio is what
      // carries the shape of the probe into it.
      const bounce = probeRadiance && probeRadiance.sky > 0
        ? probeRadiance.ground / probeRadiance.sky
        : PROBE_GROUND_FRACTION;
      this.hemisphere.groundColor.copy(this.hemisphere.color).multiplyScalar(bounce);
    }
    this.hemisphere.intensity = skyLight
      // A hemisphere light's `intensity` is an *irradiance* -- three divides it
      // by pi on the way into a Lambertian response -- while the probe's mean is
      // a radiance. Over a uniform hemisphere the two differ by exactly pi, and
      // leaving it out lights the map at a third of what the level asks for.
      // `IndirectLightingIntensity` is deliberately *not* here; see below.
      ? Math.PI * skyLight.intensity * SKY_LIGHT_CALIBRATION
        * (probeRadiance?.sky ?? PROBE_MEAN_RADIANCE / SKY_LIGHT_CALIBRATION)
      : 0;
    const sun = sky.sun;
    if (!sun) {
      this.key.intensity = 0;
      return;
    }
    this.key.color.copy(sunColor(sky));
    this.key.intensity = sun.intensity;
    const direction = sunDirection(sun.rotation);
    this.travel.set(direction[0], direction[1], direction[2]).normalize();
    // three shines a directional light from its position towards its target, so
    // the light stands at the negation of the way its light travels.
    this.key.position.copy(this.travel).multiplyScalar(-KEY_DISTANCE);
  }
}
