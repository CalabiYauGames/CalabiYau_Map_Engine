// 中文：Unreal glow（六级高斯级联）+ 输出调色两个后处理 pass。

/**
 * Unreal's glow and its output stage, as the game's post-process volumes ask
 * for them.
 *
 * Three passes' worth of work in two, both sitting between the scene and the
 * canvas:
 *
 * - `UnrealGlowPass` builds the bloom -- six gaussians of very different widths
 *   summed into one -- and multiplies the scene by the vignette. Both happen in
 *   HDR, before any curve, because that is where Unreal does them: a glow added
 *   after tone mapping cannot lift anything above white, which is the entire
 *   job it has.
 * - `UnrealOutputPass` grades and tone maps once, at the end, and encodes for
 *   the display.
 *
 * The bloom is a cascade rather than six independent blurs. Unreal walks its
 * mip chain from the smallest level up, blurring each and adding what the
 * smaller ones already produced, so a wide component is carried through every
 * blur above it; six separate blurs summed at the end give a visibly harder
 * glow for the same parameters.
 *
 * What the levels change is worth naming, because it is most of the game's
 * look: `BloomThreshold` is -0.5 rather than -1, and `BloomSizeScale` is 64
 * rather than 4. A negative threshold means Unreal fades the glow in below it
 * rather than cutting -- at -0.5 a mid grey still blooms at a quarter strength
 * -- and sixteen times the size pushes every component past the point where the
 * kernel clamps, which is why `MAX_TAP_RADIUS` and `TINT_SCALE` below decide
 * what this looks like far more than the level's own numbers do.
 */

import {
  Color,
  HalfFloatType,
  LinearFilter,
  Mesh,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  RGBAFormat,
  ShaderMaterial,
  Vector2,
  WebGLRenderTarget,
  type Texture,
  type WebGLRenderer,
} from "three";
import { Pass } from "three/examples/jsm/postprocessing/Pass.js";
import type { EnvironmentPostProcess } from "../api/contracts";
import { exposureScale, toneMappingChunk } from "./unrealTonemap";

/** How many levels the glow is built across; Unreal ships exactly six. */
const BLOOM_LEVELS = 6;

/**
 * Taps either side of centre in each separable blur.
 *
 * The kernel is stretched to whatever radius the level asks for rather than
 * being sampled densely, which is the same trade Unreal makes once a component
 * grows past its own sample budget: these are low-frequency signals over
 * buffers already downsampled sixty-four times, and the alternative is a tap
 * count that scales with a radius the biggest component quotes in multiples of
 * the screen.
 */
const BLUR_TAPS = 8;
/** Where the gaussian is truncated, in standard deviations. */
const BLUR_SIGMAS = 3;

/**
 * The widest kernel Unreal will build, in the blur target's own pixels.
 *
 * This is the number that decides whether the glow is a halo or a fog, and
 * getting it wrong is what made the first version of this pass paint the
 * frame's own average colour back over every pixel in it. Unreal's blur is a
 * weighted sample sum with a fixed sample budget (`MAX_FILTER_SAMPLES`), and
 * `GetClampedKernelRadius` clamps the requested radius to that budget **in the
 * pixels of the buffer being blurred** -- not as a fraction of the screen.
 *
 * The difference is everything, because each component is blurred at a
 * different downsample level. A component asking for 19% of the screen at half
 * resolution is clamped to 127 of those pixels, which is 13% of the screen and
 * still a halo; the same clamp at a sixty-fourth of the resolution covers the
 * whole buffer, which is what makes the largest component a wash. Clamping to a
 * fraction of the *screen* instead makes every component a wash.
 */
const MAX_TAP_RADIUS = 127;

/**
 * What each component's tint is scaled by before the six are summed.
 *
 * The six gaussians are one kernel expressed as a sum, not six glows laid on
 * top of each other, so the sum is normalised by how many of them there are.
 * Without it the shipped tints add up to 0.79 and the glow adds four fifths of
 * the scene's own brightness back over every pixel -- which is a veil, and is
 * exactly what this pass shipped doing: switching the glow off moved the whole
 * frame by a tenth of its range, which no glow should.
 *
 * Epic's own `TintScale` is not public, so this is pinned by the component
 * count rather than transcribed, and the documented structure agrees: the
 * engine sums blurs at 1/2 down to 1/32 and normalises so the sum preserves
 * intensity. Between one fifth and one sixth is a fifth of the glow's strength,
 * which is well inside what the reference screenshots can settle; between
 * either of them and one is the difference between a glow and a fog.
 */
const TINT_SCALE = 1 / BLOOM_LEVELS;

const FULLSCREEN_VERTEX = /* glsl */ `
	varying vec2 vUv;
	void main() {
		vUv = uv;
		gl_Position = vec4( position.xy, 0.0, 1.0 );
	}
`;

/**
 * Unreal's own bloom setup, which is a soft threshold rather than a hard one.
 *
 * `saturate( ( luminance - threshold ) * 0.5 )` is the whole of it: it reaches
 * full strength half a unit of luminance above the threshold and fades to
 * nothing half a unit below, so a negative threshold blooms the entire image at
 * a strength that still rises with brightness.
 */
const THRESHOLD_FRAGMENT = /* glsl */ `
	uniform sampler2D tDiffuse;
	uniform float threshold;
	varying vec2 vUv;
	void main() {
		vec3 color = texture2D( tDiffuse, vUv ).rgb;
		float luminance = dot( color, vec3( 0.3, 0.59, 0.11 ) );
		gl_FragColor = vec4( color * clamp( ( luminance - threshold ) * 0.5, 0.0, 1.0 ), 1.0 );
	}
`;

const DOWNSAMPLE_FRAGMENT = /* glsl */ `
	uniform sampler2D tDiffuse;
	uniform vec2 texelSize;
	varying vec2 vUv;
	void main() {
		// Four bilinear taps on the corners of the source texel quad, which is
		// the sixteen-texel box filter Unreal downsamples with for the price of
		// four fetches.
		vec4 sum = texture2D( tDiffuse, vUv + texelSize * vec2( -1.0, -1.0 ) )
			+ texture2D( tDiffuse, vUv + texelSize * vec2( 1.0, -1.0 ) )
			+ texture2D( tDiffuse, vUv + texelSize * vec2( -1.0, 1.0 ) )
			+ texture2D( tDiffuse, vUv + texelSize * vec2( 1.0, 1.0 ) );
		gl_FragColor = sum * 0.25;
	}
`;

/**
 * One half of a separable gaussian, plus whatever the smaller levels made.
 *
 * `tAdditive` is the cascade: the accumulated result of every level below this
 * one, sampled at this level's resolution so the upsample is the bilinear
 * filter's own. It is added after the blur rather than before, so a component
 * is blurred by its own kernel exactly once.
 */
const blurFragment = (taps: number): string => /* glsl */ `
	uniform sampler2D tDiffuse;
	uniform sampler2D tAdditive;
	uniform vec2 direction;
	uniform vec3 tint;
	uniform float additive;
	varying vec2 vUv;
	void main() {
		vec3 sum = vec3( 0.0 );
		float total = 0.0;
		for ( int i = 0; i <= ${taps}; i ++ ) {
			float position = float( i ) / float( ${taps} );
			float sigmas = position * ${BLUR_SIGMAS.toFixed(1)};
			float weight = exp( -0.5 * sigmas * sigmas );
			if ( i == 0 ) {
				sum += texture2D( tDiffuse, vUv ).rgb * weight;
				total += weight;
			} else {
				vec2 offset = direction * position;
				sum += ( texture2D( tDiffuse, vUv + offset ).rgb + texture2D( tDiffuse, vUv - offset ).rgb ) * weight;
				total += weight * 2.0;
			}
		}
		vec3 blurred = sum / total * tint;
		gl_FragColor = vec4( blurred + texture2D( tAdditive, vUv ).rgb * additive, 1.0 );
	}
`;

/**
 * Scene times vignette, plus glow.
 *
 * The vignette is Unreal's natural one -- `cos^4` of the angle off the lens
 * axis, which is what a real lens does and what `ComputeVignetteMask` computes
 * -- measured in a space normalised by the viewport's *height*, so the falloff
 * is a circle rather than an ellipse. It multiplies the scene and not the glow,
 * which is the order the tonemapper applies them in.
 */
const COMPOSITE_FRAGMENT = /* glsl */ `
	uniform sampler2D tDiffuse;
	uniform sampler2D tBloom;
	uniform float bloomIntensity;
	uniform float vignetteIntensity;
	uniform float aspect;
	varying vec2 vUv;
	void main() {
		vec4 scene = texture2D( tDiffuse, vUv );
		vec2 lens = ( vUv - 0.5 ) * 2.0 * vec2( aspect, 1.0 ) * vignetteIntensity;
		float tangentSquared = dot( lens, lens );
		float vignette = 1.0 / ( ( tangentSquared + 1.0 ) * ( tangentSquared + 1.0 ) );
		vec3 color = scene.rgb * vignette + texture2D( tBloom, vUv ).rgb * bloomIntensity;
		gl_FragColor = vec4( color, scene.a );
	}
`;

function fullscreenMaterial(fragmentShader: string, uniforms: Record<string, { value: unknown }>): ShaderMaterial {
  return new ShaderMaterial({
    uniforms,
    vertexShader: FULLSCREEN_VERTEX,
    fragmentShader,
    blending: NoBlending,
    depthTest: false,
    depthWrite: false,
  });
}

/** Half-float, because everything here is above white until the last pass. */
function glowTarget(width: number, height: number): WebGLRenderTarget {
  const target = new WebGLRenderTarget(Math.max(1, width), Math.max(1, height), {
    type: HalfFloatType,
    format: RGBAFormat,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
  });
  return target;
}

/**
 * Draw one full-screen quad with one material into one target.
 *
 * three's own `FullScreenQuad` would do, but it owns a camera and a mesh per
 * instance and this pass wants twenty materials against one quad.
 */
class Blitter {
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly mesh = new Mesh(new PlaneGeometry(2, 2));

  draw(renderer: WebGLRenderer, material: ShaderMaterial, target: WebGLRenderTarget | null): void {
    this.mesh.material = material;
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    renderer.render(this.mesh, this.camera);
    renderer.setRenderTarget(previous);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
  }
}

/** One level of the cascade: its two ping-pong targets and its blur materials. */
interface GlowLevel {
  width: number;
  height: number;
  source: WebGLRenderTarget;
  scratch: WebGLRenderTarget;
  result: WebGLRenderTarget;
}

export // 中文：Unreal 式辉光 pass：阈值下降采样 + 可分离模糊 + 合成，同时施加暗角。
class UnrealGlowPass extends Pass {
  private post: EnvironmentPostProcess;
  private readonly blitter = new Blitter();
  private levels: GlowLevel[] = [];
  private readonly size = new Vector2(1, 1);
  /** Fraction of the viewport the chain's first level is built at. */
  private scale = 1;
  private bloomEnabled = true;

  private readonly threshold = fullscreenMaterial(THRESHOLD_FRAGMENT, {
    tDiffuse: { value: null },
    threshold: { value: -1 },
  });
  private readonly downsample = fullscreenMaterial(DOWNSAMPLE_FRAGMENT, {
    tDiffuse: { value: null },
    texelSize: { value: new Vector2() },
  });
  private readonly blur = fullscreenMaterial(blurFragment(BLUR_TAPS), {
    tDiffuse: { value: null },
    tAdditive: { value: null },
    direction: { value: new Vector2() },
    tint: { value: new Color(1, 1, 1) },
    additive: { value: 0 },
  });
  private readonly composite = fullscreenMaterial(COMPOSITE_FRAGMENT, {
    tDiffuse: { value: null },
    tBloom: { value: null },
    bloomIntensity: { value: 0 },
    vignetteIntensity: { value: 0 },
    aspect: { value: 1 },
  });

  constructor(post: EnvironmentPostProcess) {
    super();
    this.post = post;
    this.needsSwap = true;
  }

  setPost(post: EnvironmentPostProcess): void {
    this.post = post;
  }

  /** Whether the six gaussians run at all; the vignette is not optional. */
  setBloomEnabled(value: boolean): void {
    this.bloomEnabled = value;
  }

  setSize(width: number, height: number): void {
    const x = Math.max(1, Math.round(width));
    const y = Math.max(1, Math.round(height));
    if (x === this.size.x && y === this.size.y && this.levels.length) return;
    this.size.set(x, y);
    this.rebuild();
  }

  /** Build the chain at a fraction of the viewport; the quality setting. */
  setScale(scale: number): void {
    if (scale === this.scale) return;
    this.scale = scale;
    this.rebuild();
  }

// 中文：按关卡宽度重建各级模糊目标。
  private rebuild(): void {
    this.release();
    // The first level is half the viewport, as Unreal's is: the setup pass
    // downsamples while it thresholds, which is free and halves everything
    // downstream.
    let width = Math.max(1, Math.round(this.size.x * this.scale * 0.5));
    let height = Math.max(1, Math.round(this.size.y * this.scale * 0.5));
    for (let level = 0; level < BLOOM_LEVELS; level += 1) {
      this.levels.push({
        width,
        height,
        source: glowTarget(width, height),
        scratch: glowTarget(width, height),
        result: glowTarget(width, height),
      });
      width = Math.max(1, Math.floor(width / 2));
      height = Math.max(1, Math.floor(height / 2));
    }
  }

  /** The sizes and tints the level states, indexed from the largest component. */
  private componentAt(level: number): { size: number; tint: Color } {
    const bloom = this.post.bloom;
    const sizes = [bloom.size1, bloom.size2, bloom.size3, bloom.size4, bloom.size5, bloom.size6];
    const tints = [bloom.tint1, bloom.tint2, bloom.tint3, bloom.tint4, bloom.tint5, bloom.tint6];
    const tint = tints[level] ?? [1, 1, 1, 1];
    return {
      size: (sizes[level] ?? 1) * bloom.sizeScale,
      tint: new Color(tint[0], tint[1], tint[2]).multiplyScalar(TINT_SCALE),
    };
  }

  /**
   * How far the blur reaches at one level, as a fraction of that level's width.
   *
   * Two things decide it, and only the second is obvious. A component's size is
   * a percentage of the *screen's* width, and every level is a scaled copy of
   * the screen -- so a fixed fraction of a level's own width is that same
   * fraction of the screen however far down the chain it sits, which is why the
   * chain costs nothing extra for a wider component.
   *
   * The clamp is the other one, and it is where the shape of the whole glow
   * comes from: a kernel is capped at a fixed number of taps *in the pixels
   * being blurred*, so the same cap is a small fraction of the screen at half
   * resolution and the entire buffer at a sixty-fourth of it. The tight
   * components stay tight and only the largest ones spread out.
   *
   * The vertical pass is stretched by the level's aspect so the kernel stays a
   * circle in pixels rather than an ellipse.
   */
  private radiusAt(level: number): number {
    const width = Math.max(1, this.levels[level].width);
    return Math.min(this.componentAt(level).size * 0.01, MAX_TAP_RADIUS / width);
  }

  render(
    renderer: WebGLRenderer,
    writeBuffer: WebGLRenderTarget,
    readBuffer: WebGLRenderTarget,
  ): void {
    const target = this.renderToScreen ? null : writeBuffer;
    const glowing = this.bloomEnabled && this.levels.length === BLOOM_LEVELS;
    if (glowing) this.renderGlow(renderer, readBuffer.texture);
    this.composite.uniforms.tDiffuse.value = readBuffer.texture;
    // With the glow off the scene stands in for it and is scaled to nothing:
    // a sampler bound to no texture at all is undefined behaviour, and a target
    // kept alive only to be black is a megabyte for a multiply by zero.
    this.composite.uniforms.tBloom.value = glowing ? this.levels[0].result.texture : readBuffer.texture;
    this.composite.uniforms.bloomIntensity.value = glowing ? this.post.bloom.intensity : 0;
    this.composite.uniforms.vignetteIntensity.value = this.post.vignetteIntensity;
    this.composite.uniforms.aspect.value = this.size.x / Math.max(1, this.size.y);
    this.blitter.draw(renderer, this.composite, target);
  }

  /** Threshold, downsample, then blur back up the chain adding as it goes. */
  private renderGlow(renderer: WebGLRenderer, scene: Texture): void {
    this.threshold.uniforms.tDiffuse.value = scene;
    this.threshold.uniforms.threshold.value = this.post.bloom.threshold;
    this.blitter.draw(renderer, this.threshold, this.levels[0].source);
    for (let level = 1; level < this.levels.length; level += 1) {
      const previous = this.levels[level - 1];
      this.downsample.uniforms.tDiffuse.value = previous.source.texture;
      (this.downsample.uniforms.texelSize.value as Vector2).set(0.5 / previous.width, 0.5 / previous.height);
      this.blitter.draw(renderer, this.downsample, this.levels[level].source);
    }
    for (let level = this.levels.length - 1; level >= 0; level -= 1) {
      const current = this.levels[level];
      const radius = this.radiusAt(level);
      const component = this.componentAt(level);
      const aspect = current.width / Math.max(1, current.height);
      // Horizontal into the scratch buffer, with no cascade yet, then vertical
      // into the result adding whatever the level below produced.
      this.blur.uniforms.tDiffuse.value = current.source.texture;
      this.blur.uniforms.tAdditive.value = current.source.texture;
      this.blur.uniforms.additive.value = 0;
      (this.blur.uniforms.tint.value as Color).set(1, 1, 1);
      (this.blur.uniforms.direction.value as Vector2).set(radius, 0);
      this.blitter.draw(renderer, this.blur, current.scratch);

      const below = this.levels[level + 1];
      this.blur.uniforms.tDiffuse.value = current.scratch.texture;
      // Never this level's own result, which is what is being written: a
      // sampler bound to the target it draws into is a feedback loop, and a
      // driver answers one by dropping the draw call entirely -- an `additive`
      // of zero is not enough, because the binding is what it objects to. The
      // scratch buffer stands in for the level with nothing below it.
      this.blur.uniforms.tAdditive.value = below ? below.result.texture : current.scratch.texture;
      this.blur.uniforms.additive.value = below ? 1 : 0;
      (this.blur.uniforms.tint.value as Color).copy(component.tint);
      (this.blur.uniforms.direction.value as Vector2).set(0, radius * aspect);
      this.blitter.draw(renderer, this.blur, current.result);
    }
  }

  private release(): void {
    for (const level of this.levels) {
      level.source.dispose();
      level.scratch.dispose();
      level.result.dispose();
    }
    this.levels = [];
  }

  dispose(): void {
    this.release();
    this.blitter.dispose();
    this.threshold.dispose();
    this.downsample.dispose();
    this.blur.dispose();
    this.composite.dispose();
  }
}

/**
 * The last pass: exposure, grading, the film curve, and the display encode.
 *
 * The shader is rebuilt when the preset changes rather than parameterised,
 * because a curve is a dozen constants and a branch per pixel would buy nothing
 * -- and because the alternative, grading inside the scene's materials, cannot
 * be invalidated reliably; see `unrealTonemap.ts`.
 */
export // 中文：输出 pass：曝光、分级与色调映射，最后编码到显示空间。
class UnrealOutputPass extends Pass {
  private readonly blitter = new Blitter();
  private material: ShaderMaterial;
  private graded: boolean;

  constructor(post: EnvironmentPostProcess, graded = true) {
    super();
    this.needsSwap = true;
    this.graded = graded;
    this.material = this.build(post);
  }

  private build(post: EnvironmentPostProcess): ShaderMaterial {
    return fullscreenMaterial(
      /* glsl */ `
	uniform sampler2D tDiffuse;
	uniform float exposure;
	varying vec2 vUv;
	${toneMappingChunk(post, this.graded)}
	void main() {
		vec4 texel = texture2D( tDiffuse, vUv );
		vec3 mapped = unrealToneMap( texel.rgb * exposure );
		// The display transfer function, written out rather than left to three:
		// this material is a raw shader and nothing else would apply one.
		vec3 encoded = mix(
			pow( mapped, vec3( 0.41666 ) ) * 1.055 - vec3( 0.055 ),
			mapped * 12.92,
			step( mapped, vec3( 0.0031308 ) )
		);
		gl_FragColor = vec4( encoded, texel.a );
	}
`,
      { tDiffuse: { value: null }, exposure: { value: exposureScale(post) } },
    );
  }

  setPost(post: EnvironmentPostProcess, graded = this.graded): void {
    this.graded = graded;
    this.material.dispose();
    this.material = this.build(post);
  }

  render(renderer: WebGLRenderer, writeBuffer: WebGLRenderTarget, readBuffer: WebGLRenderTarget): void {
    this.material.uniforms.tDiffuse.value = readBuffer.texture;
    this.blitter.draw(renderer, this.material, this.renderToScreen ? null : writeBuffer);
  }

  dispose(): void {
    this.material.dispose();
    this.blitter.dispose();
  }
}
