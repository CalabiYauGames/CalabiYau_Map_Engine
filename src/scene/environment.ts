import {
  BackSide,
  BoxGeometry,
  Color,
  HalfFloatType,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PlaneGeometry,
  PMREMGenerator,
  RGBAFormat,
  Scene,
  ShaderMaterial,
  SphereGeometry,
  WebGLRenderTarget,
  type Texture,
  type WebGLRenderer,
} from "three";
import { LUMA, WHITE_LIGHT, whitened } from "./lighting";

// 中文：环境/反射探针——为金属与光滑表面提供 IBL 亮度与图像。

/**
 * What a reflective surface in this map sees when it looks around.
 *
 * `MeshStandardMaterial` needs an environment or it has nothing to be shiny
 * with: metalness reads entirely from the reflection, so a metal surface under
 * lights alone comes out black, and a polished one loses the only cue that says
 * it is polished. The glass is the clearest case -- its base colour is nearly
 * black, which is correct for a surface that is almost all reflection, and
 * without an environment the pane simply disappears into a dark rectangle.
 *
 * There are two of these, and which one is built says a lot about what the
 * viewer is trying to be at the time.
 *
 * With a sky preset up it is the game's own: `T_HDR_venice_sunset`, the HDR
 * probe every `UGCMap_SkyRender_N` level points its `SkyLightComponent` at,
 * turned by that level's `SourceCubemapAngle` and tinted by its `LightColor`
 * and `Intensity`. This is the map's *ambient* as well as its reflections --
 * an image-based light is both -- so it replaces the hemisphere light the
 * editor rig uses rather than adding to it.
 *
 * The panorama on the sky sphere is deliberately not used for this, and the
 * game does not use it either. 晴天's sky material pushes blue to twice white;
 * an irradiance carrying that lights every green surface in the map teal.
 *
 * Without a preset it is a three-metre box with a gradient painted on it, built
 * from the same three colours as the editor lighting rig so that a reflection
 * and a diffuse response never disagree about where the light is coming from.
 */
const SKY_COLOR = 0xdfeaff;
const HORIZON_COLOR = 0x9aa6b4;
const GROUND_COLOR = 0x5c6068;
/** A soft disc standing in for the key light, so a gloss highlight has an edge. */
const SUN_COLOR = 0xfff4e2;
const SUN_INTENSITY = 6;

/** Comfortably inside `PMREMGenerator.fromScene`'s default near and far planes. */
const PROBE_BOX = 10;

function panel(color: number, tint: Color, intensity = 1): MeshBasicMaterial {
  const face = new Color().setHex(color).multiply(tint).multiplyScalar(intensity);
  return new MeshBasicMaterial({
    color: WHITE_LIGHT ? whitened(face) : face,
    side: BackSide,
  });
}

/**
 * Build the room the probe is rendered from.
 *
 * Six faces rather than a gradient shader: the box is rendered once, into a
 * mip chain that is then blurred, so the cost is paid at load and the shape
 * only has to be right at the scale a blurred reflection can resolve.
 */
function createEnvironmentScene(tint: Color): Scene {
  const scene = new Scene();
  const box = new BoxGeometry(1, 1, 1);
  const materials = [
    panel(HORIZON_COLOR, tint),
    panel(HORIZON_COLOR, tint),
    panel(SKY_COLOR, tint),
    panel(GROUND_COLOR, tint),
    panel(HORIZON_COLOR, tint),
    panel(HORIZON_COLOR, tint),
  ];
  scene.add(new Mesh(box, materials));
  // Placed where the key light is, so the highlight it leaves on a polished
  // surface lands where the shading says it should.
  const glow = new Color().setHex(SUN_COLOR).multiplyScalar(SUN_INTENSITY);
  const sun = new Mesh(new SphereGeometry(0.16, 12, 8), new MeshBasicMaterial({
    color: WHITE_LIGHT ? whitened(glow) : glow,
    side: BackSide,
  }));
  sun.position.set(0.28, 0.45, 0.18).normalize().multiplyScalar(0.42);
  scene.add(sun);
  return scene;
}

/** Everything a level says about the probe it lights its map from. */
// 中文：关卡中 SkyLight 探针的完整参数（立方体贴图、色偏、强度、朝向）。
export interface RadianceProbe {
  /** The cooked cube, uploaded; null falls back to the editor's own room. */
  cube: Texture | null;
  /** `LightColor`, linear. */
  tint: Color;
  /**
   * `Intensity` times `IndirectLightingIntensity`, which is what the ambient is.
   *
   * The second of the two is not decoration and not a fudge: Unreal counts a
   * stationary sky light's diffuse as indirect lighting, and all three of the
   * game's skies scale it by 3 to 5. Left out, every surface the sun does not
   * reach comes out near black -- which is what this viewer drew until the
   * grass was compared against the game's own screenshot and found to be a
   * tenth as bright.
   */
  intensity: number;
  /** `SourceCubemapAngle`, degrees about the vertical. */
  angle: number;
  /** `LowerHemisphereColor`, when the level asks for it to replace the probe's. */
  lowerHemisphere: Color | null;
}

/**
 * The shader the probe is redrawn through on its way into the radiance map.
 *
 * Three of the four things it does could not be done by binding the cube
 * directly. `PMREMGenerator.fromCubemap` takes the texture as it is -- it has
 * nowhere to put a tint, an intensity or a replaced hemisphere -- and three's
 * `Scene.environmentRotation` turns the *result*, which would also turn the
 * hemisphere split with it.
 *
 * The direction is the fragment's own position on a box centred on the eye,
 * carried into Unreal's axes. The scene basis is `[-X, Z, -Y]`, so going back
 * the other way is `(-x, -z, y)` -- and it has to be done here rather than by
 * rotating the box, because the yaw below is about Unreal's vertical.
 */
const PROBE_VERTEX = /* glsl */ `
	varying vec3 vDirection;
	void main() {
		vDirection = position;
		gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
	}
`;

// 中文：探针片元着色器：Unreal 轴系换算、按 SourceCubemapAngle 旋转、下半球替换与去色。
export const PROBE_FRAGMENT = /* glsl */ `
	uniform samplerCube probe;
	uniform vec3 tint;
	uniform float intensity;
	uniform float yawSin;
	uniform float yawCos;
	uniform vec3 lowerHemisphere;
	uniform float replaceLower;
	uniform float neutral;
	varying vec3 vDirection;

	void main() {
		vec3 scene = normalize( vDirection );
		vec3 unreal = vec3( -scene.x, -scene.z, scene.y );
		vec3 turned = vec3(
			unreal.x * yawCos - unreal.y * yawSin,
			unreal.x * yawSin + unreal.y * yawCos,
			unreal.z
		);
		vec3 radiance = textureCube( probe, turned ).rgb;
		// Unreal's bLowerHemisphereIsBlack -- which is really "replace the lower
		// hemisphere with this colour", the flag being older than the colour
		// beside it. The split is at the horizon and it is hard, as the game's
		// is; the convolution below softens it far more than any ramp here
		// would.
		radiance = mix( radiance, lowerHemisphere, replaceLower * step( unreal.z, 0.0 ) );
		vec3 lit = radiance * tint * intensity;
		// And the same rule the lights are whitened by, applied to what the map
		// reflects. The tint above is already neutral, but the cube underneath it
		// is not: it is T_HDR_venice_sunset, a real captured sunset, so a
		// polished surface went on returning orange long after every light in
		// the scene had stopped being orange. Rec. 709 rather than a flat white
		// keeps the probe's own structure -- bright above, dark below, a hot spot
		// where its sun is -- which is what makes a reflection read as one.
		gl_FragColor = vec4( mix( lit, vec3( dot( lit, vec3( ${LUMA[0]}, ${LUMA[1]}, ${LUMA[2]} ) ) ), neutral ), 1.0 );
	}
`;

function createProbeScene(probe: RadianceProbe): Scene {
  const scene = new Scene();
  const yaw = probe.angle * Math.PI / 180;
  const material = new ShaderMaterial({
    uniforms: {
      probe: { value: probe.cube },
      tint: { value: probe.tint.clone() },
      intensity: { value: probe.intensity },
      yawSin: { value: Math.sin(yaw) },
      yawCos: { value: Math.cos(yaw) },
      lowerHemisphere: { value: (probe.lowerHemisphere ?? new Color(0, 0, 0)).clone() },
      replaceLower: { value: probe.lowerHemisphere ? 1 : 0 },
      neutral: { value: WHITE_LIGHT ? 1 : 0 },
    },
    vertexShader: PROBE_VERTEX,
    fragmentShader: PROBE_FRAGMENT,
    side: BackSide,
    depthWrite: false,
  });
  scene.add(new Mesh(new BoxGeometry(PROBE_BOX, PROBE_BOX, PROBE_BOX), material));
  return scene;
}

/** The room's own colours, so an untinted probe is exactly what it always was. */
const NEUTRAL = new Color(1, 1, 1);

function disposeScene(scene: Scene): void {
  scene.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) material.dispose();
  });
}

/**
 * Generate the radiance map, and hand back the way to release it.
 *
 * The generator holds render targets and compiled shaders of its own, so it is
 * disposed immediately; the texture it produced outlives it and is the caller's
 * to free.
 *
 * `tint` recolours the editor's room without changing how bright it is, which
 * is what a sky preview passed before the real probe existed and what it still
 * passes when the probe cannot be uploaded -- metal under a dusk sky reflecting
 * a grey afternoon is the one place a preview would visibly contradict itself.
 */
// 中文：用编辑器内置的渐变房间生成 PMREM 环境图（无天空预设时的回退）。
export function createEnvironment(renderer: WebGLRenderer, tint: Color = NEUTRAL): Texture {
  const generator = new PMREMGenerator(renderer);
  const scene = createEnvironmentScene(tint);
  const target = generator.fromScene(scene, 0.04);
  disposeScene(scene);
  generator.dispose();
  return target.texture;
}

/**
 * The same, from the game's own probe.
 *
 * No blur is asked for: the source is a real captured environment rather than
 * six flat panels, and `PMREMGenerator` already convolves each mip to the
 * roughness that samples it.
 */
// 中文：用游戏自带的 HDR 立方体探针生成环境图。
export function createProbeEnvironment(renderer: WebGLRenderer, probe: RadianceProbe): Texture {
  const generator = new PMREMGenerator(renderer);
  const scene = createProbeScene(probe);
  const target = generator.fromScene(scene);
  disposeScene(scene);
  generator.dispose();
  return target.texture;
}

/**
 * How bright the sky light's own cube actually is.
 *
 * The one number the ambient could not read off a level, and for a long time
 * the only one in the whole rig set by eye. What it stands for is the mean
 * radiance of `T_HDR_venice_sunset` -- the cube every `UGCMap_SkyRender_N`
 * points its `SkyLightComponent` at -- and Unreal's `Intensity` and
 * `IndirectLightingIntensity` are multipliers *on that*, so without it the
 * level's own numbers have nothing to scale.
 *
 * three cannot supply it: `getIBLIrradiance` reads the most blurred level of a
 * `PMREMGenerator` result and comes back at one to two per cent of what went
 * in, which is the whole reason the ambient is a hemisphere light rather than
 * the probe. The baker cannot either -- it decodes the 1x1 mip the cooker
 * box-filtered for every other texture, but this one is BC6H and
 * `ue_texture.decode_texel` has no path for it, so the index records
 * `average: null`.
 *
 * The GPU has one, though: the cube is already uploaded and BC6H is decoded in
 * hardware. So it is drawn once into a small equirectangular target and read
 * back.
 *
 * **Cosine weighted, not a plain mean.** What the hemisphere light needs is the
 * irradiance a flat surface collects, and that is `pi` times the cosine-weighted
 * average over the hemisphere above it -- a bright band at the horizon
 * contributes far less to a floor than the same band overhead. Weighting by
 * `sin(theta)` alone would answer a different question and overstate every
 * sunset probe, whose brightness is nearly all near the horizon.
 */

/** Wide enough that the sun's disc lands in more than one texel. */
const MEASURE_WIDTH = 128;
const MEASURE_HEIGHT = 64;

const MEASURE_FRAGMENT = /* glsl */ `
	uniform samplerCube probe;
	varying vec2 vUv;
	void main() {
		float theta = ( 1.0 - vUv.y ) * ${Math.PI.toFixed(8)};
		float phi = vUv.x * ${(Math.PI * 2).toFixed(8)};
		// Unreal's axes, because the cube is authored in them: its up is +Z, not
		// the +Y this viewer uses. Sampling it with a scene-space direction reads
		// a horizontal band as though it were the sky, which measured the ground
		// three times brighter than the sky it is lit by.
		vec3 direction = vec3( sin( theta ) * cos( phi ), sin( theta ) * sin( phi ), cos( theta ) );
		gl_FragColor = vec4( textureCube( probe, direction ).rgb, 1.0 );
	}
`;

const MEASURE_VERTEX = /* glsl */ `
	varying vec2 vUv;
	void main() {
		vUv = uv;
		gl_Position = vec4( position.xy, 0.0, 1.0 );
	}
`;

/** IEEE half to a JS number; `readRenderTargetPixels` hands back raw shorts. */
function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1;
  const exponent = (bits & 0x7c00) >> 10;
  const fraction = bits & 0x03ff;
  if (exponent === 0) return sign * Math.pow(2, -14) * (fraction / 1024);
  if (exponent === 0x1f) return fraction ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
}

/** Rec. 709, so a colour is reduced to the one number the intensity wants. */
const MEASURE_LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * Measure the cube, or hand back null if this context will not read it back.
 *
 * Null rather than a guess: the caller keeps its own fallback, and a silently
 * wrong ambient is exactly the failure this function exists to end.
 */
// 中文：探针的平均辐亮度（上半球为天空，下半球为地面反弹）。
export interface ProbeRadiance {
  /** Cosine-weighted mean over the upper hemisphere: what a floor collects. */
  sky: number;
  /** The same below the horizon, which is the ground bounce a wall also sees. */
  ground: number;
}

// 中文：将立方体探针画到小尺寸等距柱状图并回读，做余弦加权平均；失败返回 null。
export function measureProbeRadiance(renderer: WebGLRenderer, cube: Texture): ProbeRadiance | null {
  const target = new WebGLRenderTarget(MEASURE_WIDTH, MEASURE_HEIGHT, {
    type: HalfFloatType,
    format: RGBAFormat,
    depthBuffer: false,
    stencilBuffer: false,
  });
  const material = new ShaderMaterial({
    uniforms: { probe: { value: cube } },
    vertexShader: MEASURE_VERTEX,
    fragmentShader: MEASURE_FRAGMENT,
    depthTest: false,
    depthWrite: false,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), material);
  const scene = new Scene();
  scene.add(quad);
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const previous = renderer.getRenderTarget();
  try {
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    const pixels = new Uint16Array(MEASURE_WIDTH * MEASURE_HEIGHT * 4);
    renderer.readRenderTargetPixels(target, 0, 0, MEASURE_WIDTH, MEASURE_HEIGHT, pixels);
    let skyWeighted = 0;
    let skyWeight = 0;
    let groundWeighted = 0;
    let groundWeight = 0;
    for (let y = 0; y < MEASURE_HEIGHT; y += 1) {
      // `readRenderTargetPixels` returns rows bottom-up, which is the same way
      // the shader's own `vUv.y` runs, so the two agree without a flip.
      const v = (y + 0.5) / MEASURE_HEIGHT;
      const theta = (1 - v) * Math.PI;
      const cosine = Math.cos(theta);
      // Both halves, separately. The upper one is what a floor collects; the
      // lower one is the bounce a *wall* also sees, and a wall is what every
      // block of a picture is. Assuming that bounce is a fixed fraction of the
      // sky is the last place in the ambient a number was set by eye.
      const solid = Math.sin(theta) * Math.abs(cosine);
      if (solid <= 0) continue;
      for (let x = 0; x < MEASURE_WIDTH; x += 1) {
        const index = (y * MEASURE_WIDTH + x) * 4;
        const luma = MEASURE_LUMA[0] * halfToFloat(pixels[index])
          + MEASURE_LUMA[1] * halfToFloat(pixels[index + 1])
          + MEASURE_LUMA[2] * halfToFloat(pixels[index + 2]);
        if (!Number.isFinite(luma)) return null;
        if (cosine > 0) { skyWeighted += luma * solid; skyWeight += solid; }
        else { groundWeighted += luma * solid; groundWeight += solid; }
      }
    }
    if (skyWeight <= 0) return null;
    const sky = skyWeighted / skyWeight;
    const ground = groundWeight > 0 ? groundWeighted / groundWeight : 0;
    if (!Number.isFinite(sky) || sky <= 0 || !Number.isFinite(ground)) return null;
    return { sky, ground };
  } catch {
    // A context that cannot read a half-float target back is a context that
    // keeps the fallback; there is nothing here worth failing a load over.
    return null;
  } finally {
    renderer.setRenderTarget(previous);
    quad.geometry.dispose();
    material.dispose();
    target.dispose();
  }
}
