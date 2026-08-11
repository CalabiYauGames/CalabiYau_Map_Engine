/**
 * Unreal's exponential height fog, as the game's own levels configure it.
 *
 * It is the single largest thing separating the three sky presets: a clear map
 * hazes blue, a dusk one orange and an overcast one grey, and every one of the
 * numbers behind that is stated by the level rather than chosen here.
 *
 * The model is Unreal's, from `HeightFogCommon.ush`. Along a ray from the
 * camera to a point, the density falls off exponentially with height, so the
 * amount of fog is the line integral of that density:
 *
 *     origin   = density * 2^(-falloff * (cameraHeight - fogHeight))
 *     falloffZ = falloff * rayHeight
 *     integral = origin * (1 - 2^(-falloffZ)) / falloffZ * rayLength
 *     fog      = 1 - 2^(-integral)
 *
 * with the quotient replaced by its limit of `ln 2` where `falloffZ` is near
 * zero -- a horizontal ray, which is the commonest case of all and the one
 * where the naive form divides by zero.
 *
 * Two conversions are needed and both live here. Unreal quotes both rates per
 * thousand world units, and a world unit is a centimetre, so a rate per scene
 * metre is the published number divided by ten; heights and distances are plain
 * centimetres, so they are divided by a hundred.
 */

import { Color } from "three";
import type { EnvironmentFog } from "../api/contracts";

const CENTIMETRES_PER_METRE = 100;
/** Unreal quotes `FogDensity` and `FogHeightFalloff` per thousand world units. */
const UNREAL_RATE_UNITS = 1000;
/** Where the closed form gives way to its limit; Unreal's own threshold. */
const FLAT_RAY = 0.01;
const LN2 = Math.LN2;

/**
 * The nearest the haze is allowed to begin, whatever the level says.
 *
 * A stated departure, like `WHITE_LIGHT`, and the reason is about what a UGC
 * map is made of rather than about the fog. The levels put their start distance
 * at 41 m (50 m for 晴天) and their density is such that 黄昏 reaches 8.5% at a
 * hundred metres -- which on the game's own scenery is a whisper, and on a wall
 * of near-black dyed blocks is the whole surface. A picture built out of blocks
 * has *no* light on its shaded side to speak of, so the haze is not tinting a
 * lit surface, it is the only thing in that region of the frame: eight per cent
 * of `(0.70, 0.31, 0.23)` over black is the dark orange a builder sees instead
 * of their own black.
 *
 * Pushing the start out rather than thinning the density is deliberate: the
 * density is what makes a distant skyline read as distant, and that is worth
 * keeping. What is worth losing is haze on the thing being built.
 */
const FOG_NEAREST_START = 150;

/** One fog layer, in the scene's own metres. */
export interface FogLayer {
  /** Density per metre of ray at the layer's own height. */
  density: number;
  /** Height falloff per metre. */
  heightFalloff: number;
  /** Where that density is quoted, in scene metres above the build plane. */
  height: number;
}

/** A whole fog setup, converted once out of what the level states. */
export interface SceneFog {
  layers: FogLayer[];
  /** Linear RGB the fog adds. */
  inscattering: [number, number, number];
  /** Metres of ray that are never fogged. */
  startDistance: number;
  /** The most of the scene the fog is allowed to replace, 0 to 1. */
  maxOpacity: number;
}

/**
 * Carry one level's fog into the scene's units.
 *
 * The height comes across as a scene Y: Unreal's Z is the viewer's Y, and both
 * measure the same thing upward from the same plane, so it is only a scale.
 */
export function sceneFogFrom(fog: EnvironmentFog): SceneFog {
  const layer = (density: number, heightFalloff: number, height: number): FogLayer => ({
    density: density / (UNREAL_RATE_UNITS / CENTIMETRES_PER_METRE),
    heightFalloff: heightFalloff / (UNREAL_RATE_UNITS / CENTIMETRES_PER_METRE),
    height: height / CENTIMETRES_PER_METRE,
  });
  const layers = [layer(fog.density, fog.heightFalloff, fog.height)];
  if (fog.second && fog.second.density > 0) {
    layers.push(layer(fog.second.density, fog.second.heightFalloff, fog.height + fog.second.heightOffset));
  }
  return {
    layers,
    inscattering: [...fog.inscattering],
    startDistance: Math.max(fog.startDistance / CENTIMETRES_PER_METRE, FOG_NEAREST_START),
    maxOpacity: fog.maxOpacity,
  };
}

/**
 * One layer's line integral along a ray.
 *
 * Shared by the TypeScript and the GLSL below so that what the tests pin is
 * what the shader runs; keeping two copies of an integral in step by eye is
 * exactly the sort of thing that quietly stops being true.
 *
 * `headClimb` is how far the ray rose over the stretch the start distance
 * leaves clear. It is not a refinement: the integrand falls off with height, so
 * on a climbing ray the first metres carry more of the fog than all the rest,
 * and starting the integral at the camera's own density while only shortening
 * its length fogs a steep ray as though it had begun forty metres lower than it
 * did. That is the whole of "the haze starts too early".
 */
function layerIntegral(layer: FogLayer, cameraHeight: number, headClimb: number, rayHeight: number, rayLength: number): number {
  const origin = layer.density * Math.pow(2, -layer.heightFalloff * (cameraHeight - layer.height));
  const head = Math.pow(2, -layer.heightFalloff * headClimb);
  const falloffZ = Math.max(-127, layer.heightFalloff * rayHeight);
  const quotient = Math.abs(falloffZ) > FLAT_RAY ? (1 - Math.pow(2, -falloffZ)) / falloffZ : LN2;
  return origin * head * quotient * rayLength;
}

/**
 * How much of a point is fog, from 0 (clear) to `maxOpacity`.
 *
 * `to` is the point in scene metres and `from` is the camera.
 */
export function fogOpacity(fog: SceneFog, from: readonly number[], to: readonly number[]): number {
  const ray = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const length = Math.hypot(ray[0], ray[1], ray[2]);
  const travelled = Math.max(0, length - fog.startDistance);
  if (travelled <= 0) return 0;
  // The unfogged head of the ray is taken off its length *and* off the height
  // the integral starts at; see `layerIntegral` for why the second half of that
  // is the half that matters.
  const scale = travelled / length;
  const headClimb = ray[1] * (1 - scale);
  let integral = 0;
  for (const layer of fog.layers) integral += layerIntegral(layer, from[1], headClimb, ray[1] * scale, travelled);
  return Math.min(fog.maxOpacity, 1 - Math.pow(2, -integral));
}

/**
 * The same, for a ray that never ends: what the sky sphere gets.
 *
 * The sky is drawn on a dome a few metres across, but what it stands for is at
 * an unbounded distance, so its fog is the limit of the integral as the ray
 * grows. For a ray that climbs, `2^(-falloff * length * rise)` vanishes and the
 * length cancels, leaving `origin / (falloff * rise)` -- a finite amount of fog
 * that thins as you look further up. For a ray that is level or descends the
 * integral grows without bound, which is the horizon being solid haze.
 *
 * This is why the game's sky hazes to its fog colour at the horizon while its
 * zenith stays clear, and it is most of what the preview was missing.
 *
 * The start distance belongs here too, and leaving it out was a bug worth its
 * own paragraph: the head of every ray is clear, and on a *climbing* ray that
 * head is the densest part of the whole integral -- the integrand falls off
 * with height, so the first forty metres are worth more than the rest put
 * together. Skipping them is one factor, `2^(-falloff · rise · start)`.
 */
export function skyFogOpacity(fog: SceneFog, cameraHeight: number, rise: number): number {
  if (rise <= 0) return fog.maxOpacity;
  let integral = 0;
  for (const layer of fog.layers) {
    const origin = layer.density * Math.pow(2, -layer.heightFalloff * (cameraHeight - layer.height));
    const climbed = layer.heightFalloff * rise;
    integral += origin * Math.pow(2, -climbed * fog.startDistance) / climbed;
  }
  return Math.min(fog.maxOpacity, 1 - Math.pow(2, -integral));
}

/** The uniforms a fogged material needs; one array entry per layer. */
export const FOG_LAYER_LIMIT = 2;

/**
 * The uniform objects every fogged material shares.
 *
 * One set by reference rather than one per material, for the same reason the
 * actor materials share their clock: the camera's height changes every frame
 * and the rest changes with the preset, and either way it is one assignment
 * that reaches all of them.
 */
export class FogUniforms {
  readonly fogInscattering = { value: new Color(1, 1, 1) };
  readonly fogMaxOpacity = { value: 1 };
  readonly fogStartDistance = { value: 0 };
  readonly fogDensity0 = { value: new Array<number>(FOG_LAYER_LIMIT).fill(0) };
  readonly fogFalloff0 = { value: new Array<number>(FOG_LAYER_LIMIT).fill(1) };
  readonly fogHeight0 = { value: new Array<number>(FOG_LAYER_LIMIT).fill(0) };
  readonly fogLayers = { value: 0 };
  /** Zero when nothing is fogged, which makes every patch a multiply by zero. */
  readonly fogActive = { value: 0 };
  readonly fogCameraHeight = { value: 0 };

  /** Everything a patched shader has to be handed. */
  get all(): Record<string, { value: unknown }> {
    return {
      fogInscattering: this.fogInscattering,
      fogMaxOpacity: this.fogMaxOpacity,
      fogStartDistance: this.fogStartDistance,
      fogDensity0: this.fogDensity0,
      fogFalloff0: this.fogFalloff0,
      fogHeight0: this.fogHeight0,
      fogLayers: this.fogLayers,
      fogActive: this.fogActive,
      fogCameraHeight: this.fogCameraHeight,
    };
  }

  set(fog: SceneFog | null): void {
    if (!fog || fog.layers.length === 0) {
      this.fogActive.value = 0;
      this.fogLayers.value = 0;
      return;
    }
    const layers = fog.layers.slice(0, FOG_LAYER_LIMIT);
    this.fogInscattering.value.setRGB(fog.inscattering[0], fog.inscattering[1], fog.inscattering[2]);
    this.fogMaxOpacity.value = fog.maxOpacity;
    this.fogStartDistance.value = fog.startDistance;
    layers.forEach((layer, index) => {
      this.fogDensity0.value[index] = layer.density;
      // Never zero: the sky's integral divides by it, and a level that asked
      // for a fog of uniform height would divide by zero rather than fill the
      // sky with haze.
      this.fogFalloff0.value[index] = layer.heightFalloff || 1e-6;
      this.fogHeight0.value[index] = layer.height;
    });
    this.fogLayers.value = layers.length;
    this.fogActive.value = 1;
  }

  /** The camera's height is half of where a ray starts; see `layerIntegral`. */
  follow(height: number): void {
    this.fogCameraHeight.value = height;
  }
}

/**
 * The one set every fogged material in the scene binds.
 *
 * A singleton rather than an instance per owner, for the same reason the actor
 * materials share a clock: the sky preview, the ground, the water and ninety
 * thousand blocks are all hazed by the same fog, it changes once when a preset
 * is chosen and once per frame as the camera climbs, and two copies of it would
 * be two things to keep in step by hand.
 */
export const sceneFogUniforms = new FogUniforms();

/**
 * The GLSL half, written once and spliced into whichever materials are fogged.
 *
 * That is now everything the viewer draws in a world: the map's own blocks as
 * well as the sky, the ground and the water. It was the preview's surfaces
 * alone for one release, and the seam that left was real -- the game hazes a
 * block at a hundred metres by about the same amount it hazes the ground under
 * it, and hazing only one of the two is more obviously wrong than hazing
 * neither. What made it affordable is that the uniforms are shared by
 * reference: `fogActive` is zero until a preset is up, so a material compiled
 * before one was chosen costs a multiply by zero rather than a recompile.
 */
export const FOG_UNIFORMS = /* glsl */ `
	uniform vec3 fogInscattering;
	uniform float fogMaxOpacity;
	uniform float fogStartDistance;
	uniform float fogDensity0[ ${FOG_LAYER_LIMIT} ];
	uniform float fogFalloff0[ ${FOG_LAYER_LIMIT} ];
	uniform float fogHeight0[ ${FOG_LAYER_LIMIT} ];
	uniform int fogLayers;
	uniform float fogActive;
	uniform float fogCameraHeight;

	float fogLayerOrigin( int layer ) {
		return fogDensity0[ layer ] * exp2( -fogFalloff0[ layer ] * ( fogCameraHeight - fogHeight0[ layer ] ) );
	}
`;

/** The finite form, for a surface at a known distance. */
export const FOG_SURFACE = /* glsl */ `
	float fogOpacityOf( vec3 ray ) {
		float rayLength = length( ray );
		float travelled = max( 0.0, rayLength - fogStartDistance );
		if ( travelled <= 0.0 ) return 0.0;
		float scale = travelled / max( rayLength, 1e-4 );
		float headClimb = ray.y * ( 1.0 - scale );
		float integral = 0.0;
		for ( int layer = 0; layer < ${FOG_LAYER_LIMIT}; layer ++ ) {
			if ( layer >= fogLayers ) break;
			float head = exp2( -fogFalloff0[ layer ] * headClimb );
			float falloffZ = max( -127.0, fogFalloff0[ layer ] * ray.y * scale );
			float quotient = abs( falloffZ ) > ${FLAT_RAY} ? ( 1.0 - exp2( -falloffZ ) ) / falloffZ : ${LN2.toFixed(7)};
			integral += fogLayerOrigin( layer ) * head * quotient * travelled;
		}
		return min( fogMaxOpacity, 1.0 - exp2( -integral ) ) * fogActive;
	}
`;

/** The unbounded form, for the dome: see `skyFogOpacity`. */
export const FOG_SKY = /* glsl */ `
	float fogOpacityAlong( vec3 direction ) {
		float rise = direction.y;
		if ( rise <= 0.0 ) return fogMaxOpacity * fogActive;
		float integral = 0.0;
		for ( int layer = 0; layer < ${FOG_LAYER_LIMIT}; layer ++ ) {
			if ( layer >= fogLayers ) break;
			// The head of the ray is clear here exactly as it is for a surface,
			// and on a climbing ray it is the densest part of it: the integrand
			// falls off with height, so the first metres are worth more than all
			// the rest. Skipping them is a factor of exp2( -k * rise * start ).
			float climbed = fogFalloff0[ layer ] * rise;
			integral += fogLayerOrigin( layer ) * exp2( -climbed * fogStartDistance ) / climbed;
		}
		return min( fogMaxOpacity, 1.0 - exp2( -integral ) ) * fogActive;
	}
`;

/**
 * Where the fog lands: on the *lit* result, immediately before it is graded.
 *
 * Hazing a base colour and then lighting it puts the sun back on top of the
 * mist it is supposed to be behind, so the anchor is the tone-mapping include
 * rather than anything to do with `diffuseColor`. The include is kept, so a
 * material can be fogged and tone mapped in either order of patching.
 */
export const FOG_APPLY_ANCHOR = "#include <tonemapping_fragment>";

const FOG_RAY = "vSurfaceWorld - cameraPosition";

/**
 * An additive surface fades rather than taking the fog's own colour.
 *
 * Inscattering is light the atmosphere adds along the ray, and a beam or a
 * flame is already only what it adds -- mixing haze into it would make the fog
 * itself glow wherever an effect happened to be drawn over it. Unreal treats
 * translucency the same way: the fog attenuates, and the inscattering rides on
 * whatever opaque surface is behind.
 */
export const FOG_APPLY = /* glsl */ `
	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogInscattering, fogOpacityOf( ${FOG_RAY} ) );
	#include <tonemapping_fragment>`;

export const FOG_APPLY_ADDITIVE = /* glsl */ `
	gl_FragColor.rgb *= 1.0 - fogOpacityOf( ${FOG_RAY} );
	#include <tonemapping_fragment>`;

/**
 * Rewrite one material's fragment stage to haze with the level's height fog.
 *
 * The caller is responsible for `vSurfaceWorld`, which `surfaceCommon` puts
 * there -- it is shared with the shadows and the occlusion, and computing it
 * three times would be three varyings for one vector.
 */
export function applySurfaceFog(shader: { fragmentShader: string }, additive = false): void {
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", FOG_UNIFORMS + FOG_SURFACE + "void main() {")
    .replace(FOG_APPLY_ANCHOR, additive ? FOG_APPLY_ADDITIVE : FOG_APPLY);
}
