/**
 * Screen-space ambient occlusion, with the parameters the level's own
 * post-process volume states.
 *
 * What it is for here is contact: a map built out of one-metre boxes has an
 * enormous amount of geometry meeting other geometry at right angles, and
 * without occlusion every one of those joins is lit by the full sky light from
 * both sides and reads as a seam rather than as a corner. The game asks for
 * `AmbientOcclusionIntensity` 0.74 with a two-metre radius, which is a strong
 * effect at exactly the scale a block is.
 *
 * Two things make this cheap enough to leave on. It runs at the resolution of
 * the depth prepass that already exists for the soft particles rather than at
 * the viewport's, and it is applied *inside the materials* -- multiplied into
 * the indirect terms only, which is where Unreal applies it and is why a
 * shadowed corner still gets its full share of direct sunlight.
 *
 * `AmbientOcclusionStaticFraction` is not decoration either. Unreal uses it to
 * decide how much occlusion lands on lighting it considers already baked, and a
 * stationary sky light's diffuse is exactly that -- so the game's 0.6 means
 * six-tenths of the occlusion reaches the ambient, which is the difference
 * between a corner that is darker and a corner that is black.
 */

import {
  LinearFilter,
  Matrix4,
  Mesh,
  NoBlending,
  OrthographicCamera,
  PlaneGeometry,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
  Vector2,
  WebGLRenderTarget,
  type DepthTexture,
  type PerspectiveCamera,
  type WebGLRenderer,
} from "three";
import type { EnvironmentPostProcess } from "../../api/contracts";

const CENTIMETRES_PER_METRE = 100;

/** Hemisphere taps per pixel. Twelve is where the noise stops being structured. */
const TAPS = 12;

/**
 * How far away a surface has to be before it is occluded at all.
 *
 * The one number in this file that is not the level's, and it is there for what
 * this estimator does badly rather than for what the game does. The radius is a
 * *world* distance, so on screen it grows without limit as a surface comes
 * closer: two metres across is a handful of pixels at eighty metres and most of
 * the frame at three. Everything the pass gets wrong is proportional to that
 * screen radius -- the normal is a cross product of screen-space derivatives and
 * is nonsense along a silhouette, and a build standing against the sky is very
 * nearly all silhouette -- so a shape that is clean in the distance smears into
 * a flat dark mass as it is walked up to.
 *
 * So the occlusion is faded *in* with distance as well as out. Below
 * `AO_NEAR_START` there is none; it reaches full strength `AO_NEAR_RADIUS`
 * further on, and Unreal's own fade takes it away again past its distance.
 *
 * The cost is real and worth stating: contact is exactly what occlusion is for,
 * and the corner of a block a couple of metres from the eye is where it read
 * best. This trades that away for a near field that is never wrong.
 */
const AO_NEAR_START = 12;
/** Scene metres from `AO_NEAR_START` over which it comes up to full. */
const AO_NEAR_RADIUS = 14;

/**
 * The uniforms every occluded material binds, by reference.
 *
 * `sceneAoReady` is what makes the patch safe to compile into a material that
 * may never get a buffer: at zero the lookup is mixed out entirely, which
 * matters because an unbound sampler reads zero -- fully occluded -- and would
 * otherwise turn the ambient off across the whole map.
 */
export const ambientOcclusionUniforms = {
  sceneAoMap: { value: null as unknown as { isTexture: true } | null },
  /** Drawing-buffer pixels, which is what `gl_FragCoord.xy` is measured in. */
  sceneAoSize: { value: new Vector2(1, 1) },
  sceneAoReady: { value: 0 },
};

export const AO_UNIFORMS = /* glsl */ `
	uniform sampler2D sceneAoMap;
	uniform vec2 sceneAoSize;
	uniform float sceneAoReady;
`;

/**
 * Where the occlusion lands: on the indirect terms, after three's own AO map
 * has had its say.
 *
 * The specular gets the same factor as the diffuse rather than three's
 * roughness-aware `computeSpecularOcclusion`, because Unreal applies one AO to
 * both -- and because a mirror-smooth surface in a corner reflecting an
 * unoccluded sky is the artefact the whole pass exists to remove.
 *
 * The anchor is the line three sums the diffuse on rather than
 * `#include <aomap_fragment>`, which is the include immediately above it. Both
 * put the block in the same place, and the line cannot be taken away: the
 * rotated-ORM patch has to expand that chunk to reach a texel swizzle inside
 * it, and an include anchor would then be looking for a directive that patch
 * had already consumed.
 */
export const AO_ANCHOR = "vec3 totalDiffuse = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse;";

export const AO_FRAGMENT = /* glsl */ `{
		float sceneAo = mix( 1.0, texture2D( sceneAoMap, gl_FragCoord.xy / sceneAoSize ).r, sceneAoReady );
		reflectedLight.indirectDiffuse *= sceneAo;
		reflectedLight.indirectSpecular *= sceneAo;
	}
	vec3 totalDiffuse = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse;
`;

export function applyAmbientOcclusion(shader: { fragmentShader: string }): void {
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", AO_UNIFORMS + "\nvoid main() {")
    .replace(AO_ANCHOR, AO_FRAGMENT);
}

const FULLSCREEN_VERTEX = /* glsl */ `
	varying vec2 vUv;
	void main() {
		vUv = uv;
		gl_Position = vec4( position.xy, 0.0, 1.0 );
	}
`;

/**
 * The occlusion itself, from depth alone.
 *
 * There is no normal buffer to read, so the normal is the cross product of the
 * reconstructed position's own screen-space derivatives. It is wrong along a
 * silhouette -- the two derivatives straddle a discontinuity there -- and right
 * everywhere else, which for an effect that is then blurred and applied at
 * six-tenths strength is the trade worth making rather than a second prepass.
 *
 * The occlusion estimate is the horizon-style one: a tap that lands in front of
 * the surface occludes it, weighted by how far in front and rejected entirely
 * once it is further away than the radius, which is what stops a foreground
 * object from darkening the distance behind it.
 */
const OCCLUSION_FRAGMENT = /* glsl */ `
	uniform sampler2D tDepth;
	uniform mat4 projection;
	uniform mat4 inverseProjection;
	uniform vec2 texelSize;
	uniform float radius;
	uniform float bias;
	uniform float power;
	uniform float intensity;
	uniform float staticFraction;
	uniform vec2 fade;
	uniform vec2 nearFade;
	varying vec2 vUv;

	vec3 viewPositionAt( vec2 uv ) {
		float depth = texture2D( tDepth, uv ).r;
		vec4 clip = vec4( uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0 );
		vec4 view = inverseProjection * clip;
		return view.xyz / view.w;
	}

	void main() {
		vec3 origin = viewPositionAt( vUv );
		// Nothing was drawn here: the cleared depth reconstructs to the far
		// plane, and occluding the sky is how a whole frame turns grey.
		if ( -origin.z > 5000.0 ) {
			gl_FragColor = vec4( 1.0 );
			return;
		}
		vec3 normal = normalize( cross( dFdx( origin ), dFdy( origin ) ) );
		if ( dot( normal, origin ) > 0.0 ) normal = -normal;

		float angle = fract( sin( dot( vUv, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ) * 6.2831853;
		float occlusion = 0.0;
		for ( int tap = 0; tap < ${TAPS}; tap ++ ) {
			// A spiral rather than a fixed kernel: the taps stay evenly spread
			// over the disc at every count, and the per-pixel rotation above
			// turns the pattern into noise the blur can average away.
			float along = ( float( tap ) + 0.5 ) / float( ${TAPS} );
			float spin = angle + along * 6.2831853 * 3.0;
			vec2 offset = vec2( cos( spin ), sin( spin ) ) * sqrt( along );
			// The radius is a world distance, so on screen it shrinks with
			// depth exactly as the surface it is measured across does.
			vec4 projected = projection * vec4( origin + vec3( offset, 0.0 ) * radius, 1.0 );
			vec2 uv = ( projected.xy / projected.w ) * 0.5 + 0.5;
			if ( uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 ) continue;
			vec3 neighbour = viewPositionAt( uv );
			vec3 toNeighbour = neighbour - origin;
			float distance = length( toNeighbour );
			if ( distance > radius || distance < 1e-4 ) continue;
			float facing = max( 0.0, dot( normal, toNeighbour / distance ) - bias );
			occlusion += facing * ( 1.0 - distance / radius );
		}
		float open = clamp( 1.0 - occlusion * ( 2.0 / float( ${TAPS} ) ), 0.0, 1.0 );
		float shaped = pow( open, power );
		float applied = 1.0 - ( 1.0 - shaped ) * intensity;
		float ao = mix( 1.0, applied, staticFraction );
		// Unreal fades the whole effect out past its own distance, so a map
		// seen from the air does not pay for occlusion it cannot resolve -- and
		// it is faded *in* over the near field, where this estimator's
		// screen-space radius grows without limit and drags its silhouette
		// errors across whole surfaces with it. See AO_NEAR_START.
		float away = clamp( ( -origin.z - fade.x ) * fade.y, 0.0, 1.0 );
		float close = 1.0 - clamp( ( -origin.z - nearFade.x ) * nearFade.y, 0.0, 1.0 );
		gl_FragColor = vec4( vec3( mix( ao, 1.0, max( away, close ) ) ), 1.0 );
	}
`;

/**
 * A depth-aware blur, which is the half of this that makes it usable.
 *
 * A plain box blur pulls the occlusion at a near corner across the silhouette
 * onto whatever is behind it, and the result is a halo around every block. The
 * weight below rejects a tap whose depth is far from the centre's, so the blur
 * only ever averages samples that are on the same surface.
 */
const BLUR_FRAGMENT = /* glsl */ `
	uniform sampler2D tDiffuse;
	uniform sampler2D tDepth;
	uniform vec2 direction;
	uniform vec2 depthRange;
	varying vec2 vUv;

	float viewDepthAt( vec2 uv ) {
		float depth = texture2D( tDepth, uv ).r;
		return ( depthRange.x * depthRange.y ) / ( ( depthRange.y - depthRange.x ) * depth - depthRange.y );
	}

	void main() {
		float centre = viewDepthAt( vUv );
		// The tolerance grows with distance rather than being a fixed metre:
		// two neighbouring texels of a floor seen at a hundred metres are
		// genuinely metres apart in depth, and a fixed cut rejects every one of
		// them -- which leaves the sampling noise exactly where the blur was
		// meant to remove it.
		float tolerance = max( 0.4, abs( centre ) * 0.05 );
		float total = 1.0;
		float sum = texture2D( tDiffuse, vUv ).r;
		for ( int tap = 1; tap <= 4; tap ++ ) {
			vec2 offset = direction * float( tap );
			for ( int side = 0; side < 2; side ++ ) {
				vec2 uv = vUv + ( side == 0 ? offset : -offset );
				float weight = step( abs( viewDepthAt( uv ) - centre ), tolerance );
				sum += texture2D( tDiffuse, uv ).r * weight;
				total += weight;
			}
		}
		gl_FragColor = vec4( vec3( sum / total ), 1.0 );
	}
`;

function material(fragmentShader: string, uniforms: Record<string, { value: unknown }>): ShaderMaterial {
  return new ShaderMaterial({
    uniforms,
    vertexShader: FULLSCREEN_VERTEX,
    fragmentShader,
    blending: NoBlending,
    depthTest: false,
    depthWrite: false,
  });
}

function aoTarget(width: number, height: number): WebGLRenderTarget {
  return new WebGLRenderTarget(Math.max(1, width), Math.max(1, height), {
    type: UnsignedByteType,
    format: RGBAFormat,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
  });
}

/**
 * Which instance the shared uniforms above currently describe.
 *
 * The same hazard the sun's cascades have: React's strict mode builds the
 * viewport twice, and a pass disposed after its replacement is already running
 * would otherwise unbind the live one's buffer -- which reads as an ambient
 * that vanishes at boot and comes back on the next settings change.
 */
let owner: AmbientOcclusion | null = null;

export class AmbientOcclusion {
  private target: WebGLRenderTarget | null = null;
  private scratch: WebGLRenderTarget | null = null;
  private enabled = false;
  private readonly size = new Vector2(1, 1);
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad = new Mesh(new PlaneGeometry(2, 2));
  private readonly inverseProjection = new Matrix4();

  private readonly occlusion = material(OCCLUSION_FRAGMENT, {
    tDepth: { value: null },
    projection: { value: new Matrix4() },
    inverseProjection: { value: new Matrix4() },
    texelSize: { value: new Vector2() },
    radius: { value: 2 },
    bias: { value: 0.02 },
    power: { value: 1 },
    intensity: { value: 0.5 },
    staticFraction: { value: 1 },
    fade: { value: new Vector2(1e9, 0) },
    nearFade: { value: new Vector2(AO_NEAR_START, 1 / AO_NEAR_RADIUS) },
  });
  private readonly blur = material(BLUR_FRAGMENT, {
    tDiffuse: { value: null },
    tDepth: { value: null },
    direction: { value: new Vector2() },
    depthRange: { value: new Vector2(0.01, 2500) },
  });

  get active(): boolean {
    return this.enabled && this.target !== null;
  }

  setEnabled(value: boolean): void {
    if (value === this.enabled) return;
    this.enabled = value;
    if (value) {
      owner = this;
      return;
    }
    this.release();
    this.standDown();
  }

  /** Put the shared uniforms back to "no buffer", if they are still ours. */
  private standDown(): void {
    if (owner !== this && owner !== null) return;
    owner = null;
    ambientOcclusionUniforms.sceneAoReady.value = 0;
    ambientOcclusionUniforms.sceneAoMap.value = null;
  }

  /** Sized to the depth buffer it reads, which is already a half-resolution one. */
  setSize(width: number, height: number): void {
    const x = Math.max(1, Math.round(width));
    const y = Math.max(1, Math.round(height));
    if (x === this.size.x && y === this.size.y && this.target) return;
    this.size.set(x, y);
    if (!this.enabled) return;
    this.release();
    this.target = aoTarget(x, y);
    this.scratch = aoTarget(x, y);
  }

  /** Adopt the level's own occlusion parameters. */
  configure(post: EnvironmentPostProcess | null): void {
    const settings = post?.ambientOcclusion;
    const uniforms = this.occlusion.uniforms;
    uniforms.radius.value = (settings?.radius ?? 200) / CENTIMETRES_PER_METRE;
    uniforms.power.value = Math.max(0.01, settings?.power ?? 2);
    uniforms.intensity.value = Math.min(1, Math.max(0, settings?.intensity ?? 0.5));
    uniforms.staticFraction.value = Math.min(1, Math.max(0, settings?.staticFraction ?? 1));
    const fadeStart = (settings?.fadeDistance ?? 8000) / CENTIMETRES_PER_METRE;
    const fadeRadius = Math.max(1, (settings?.fadeRadius ?? 5000) / CENTIMETRES_PER_METRE);
    (uniforms.fade.value as Vector2).set(fadeStart, 1 / fadeRadius);
    // The near fade is this viewer's, not the level's, so it is set from the
    // constants rather than from `settings` -- but it is clamped against the far
    // one, because a level whose own fade begins closer than this would
    // otherwise leave a band with no occlusion at either end and none in
    // between, and the pass would be running for nothing.
    const nearStart = Math.min(AO_NEAR_START, Math.max(0, fadeStart - AO_NEAR_RADIUS));
    (uniforms.nearFade.value as Vector2).set(nearStart, 1 / AO_NEAR_RADIUS);
  }

  /**
   * Build the occlusion buffer from the depth the prepass already drew.
   *
   * `viewport` is the drawing buffer the materials will read this back in, not
   * the buffer being written: the shader divides `gl_FragCoord` by it, so it has
   * to be the size of the frame rather than the size of this pass.
   */
  render(
    renderer: WebGLRenderer,
    depth: DepthTexture,
    camera: PerspectiveCamera,
    viewport: Vector2,
  ): void {
    if (!this.enabled || !this.target || !this.scratch) return;
    const uniforms = this.occlusion.uniforms;
    uniforms.tDepth.value = depth;
    (uniforms.projection.value as Matrix4).copy(camera.projectionMatrix);
    (uniforms.inverseProjection.value as Matrix4).copy(this.inverseProjection.copy(camera.projectionMatrix).invert());
    (uniforms.texelSize.value as Vector2).set(1 / this.size.x, 1 / this.size.y);
    this.draw(renderer, this.occlusion, this.scratch);

    this.blur.uniforms.tDepth.value = depth;
    (this.blur.uniforms.depthRange.value as Vector2).set(camera.near, camera.far);
    this.blur.uniforms.tDiffuse.value = this.scratch.texture;
    (this.blur.uniforms.direction.value as Vector2).set(1 / this.size.x, 0);
    this.draw(renderer, this.blur, this.target);
    this.blur.uniforms.tDiffuse.value = this.target.texture;
    (this.blur.uniforms.direction.value as Vector2).set(0, 1 / this.size.y);
    this.draw(renderer, this.blur, this.scratch);

    owner = this;
    ambientOcclusionUniforms.sceneAoMap.value = this.scratch.texture as never;
    ambientOcclusionUniforms.sceneAoSize.value.copy(viewport);
    ambientOcclusionUniforms.sceneAoReady.value = 1;
  }

  private draw(renderer: WebGLRenderer, shader: ShaderMaterial, target: WebGLRenderTarget): void {
    this.quad.material = shader;
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    renderer.render(this.quad, this.camera);
    renderer.setRenderTarget(previous);
  }

  private release(): void {
    this.target?.dispose();
    this.scratch?.dispose();
    this.target = null;
    this.scratch = null;
  }

  dispose(): void {
    this.release();
    this.enabled = false;
    this.quad.geometry.dispose();
    this.occlusion.dispose();
    this.blur.dispose();
    this.standDown();
  }
}
