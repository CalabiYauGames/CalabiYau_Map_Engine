// 中文：太阳级联阴影：单张图集内四块瓦片，自定义补丁注入光照阶段。

/**
 * The sun's cascaded shadows, as the level's own directional light asks for
 * them.
 *
 * This is the single largest thing a faithfully lit map was still missing. The
 * viewer had no shadows at all, so a stack of blocks under a clear sky read as
 * a flat wash of ambient with a directional tint, and the game's own creator
 * mode reads as solid geometry standing in sunlight.
 *
 * Everything about the setup is the level's: `DynamicShadowDistance` (91 metres
 * under 晴天, 50 under the other two), `DynamicShadowCascades`,
 * `CascadeDistributionExponent`, `CascadeTransitionFraction`,
 * `ShadowDistanceFadeoutFraction` and `LightSourceAngle`. Only the atlas
 * resolution is a preference, because it is the one number that is about the
 * machine rather than about the picture.
 *
 * Three decisions are worth stating, because each replaced something obvious
 * that does not work here.
 *
 * **three's own shadow map is not used.** A `DirectionalLight` gets one map, and
 * one map over a 256-metre footprint at any resolution a browser can afford is
 * coarser than the game's nearest cascade by two orders of magnitude. So the
 * cascades are rendered here, into one atlas, and sampled by a patch on the
 * directional light inside every lit material -- which also means the map's
 * eighty-odd materials keep the programs they already had.
 *
 * **The cascades are fitted to bounding spheres rather than to frustum
 * corners.** A box fitted to the corners changes size as the camera turns, and
 * a shadow map that changes size crawls; a sphere is invariant under rotation,
 * so the only thing left to stabilise is translation, which the texel snap
 * below handles.
 *
 * **The caster pass draws the depth-prepass layer.** That is the solid actor
 * batches and nothing else: translucent volumes must not cast (the map is made
 * of eighteen thousand air-wall blocks), and the ground plane is flat and has
 * nothing to cast onto anything.
 */

import {
  Box3,
  DepthTexture,
  Matrix4,
  MeshBasicMaterial,
  NearestFilter,
  OrthographicCamera,
  UnsignedIntType,
  Vector2,
  Vector3,
  Vector4,
  WebGLRenderTarget,
  type PerspectiveCamera,
  type Scene,
  type WebGLRenderer,
} from "three";
import type { EnvironmentSunShadow } from "../../api/contracts";

/** As many as the atlas' two-by-two grid holds, and as many as Unreal offers. */
export const MAX_CASCADES = 4;
const CENTIMETRES_PER_METRE = 100;

/**
 * How far behind the nearest caster the light's own near plane is pushed.
 *
 * A cascade only has to *cover* the geometry it shades, but it has to *contain*
 * everything that could cast into it, and that reaches back towards the sun as
 * far as the map is tall. The map's own bounds decide it where they are known;
 * this is the fallback, and 130 metres is past the 128-cell build height that
 * every map size shares.
 */
const DEFAULT_CASTER_DEPTH = 130;

/**
 * Depth bias, in the cascade's own normalised units.
 *
 * Constant and slope-scaled, because the two failure modes are different: a
 * surface facing the sun needs almost nothing, and one lit at a grazing angle
 * spans many depth values inside a single texel. The values are the smallest
 * that leave a one-metre cube standing on a floor free of acne at the coarsest
 * cascade this ships.
 */
const DEPTH_BIAS = 0.0009;
const SLOPE_BIAS = 0.0035;

/**
 * How wide a shadow's edge is, per degree the sun subtends and metre of gap.
 *
 * A real penumbra grows with the distance between caster and receiver, which a
 * single-radius PCF cannot express -- so this is the fixed part: the filter is
 * sized so that a contact shadow is sharp and the softest cascade is about as
 * soft as `LightSourceAngle` implies at the distance that cascade covers.
 */
const PENUMBRA_TEXELS = 1.5;

// 中文：阴影 uniform 集合：图集、各级矩阵/分割距离/模糊半径。
export interface ShadowUniforms {
  sunShadowMap: { value: DepthTexture | null };
  sunShadowMatrices: { value: Matrix4[] };
  sunShadowSplits: { value: number[] };
  sunShadowCount: { value: number };
  sunShadowTexel: { value: Vector2 };
  sunShadowRadius: { value: number[] };
  sunShadowFade: { value: Vector2 };
  sunShadowStrength: { value: number };
  sunShadowTransition: { value: number };
}

/**
 * The uniforms every shadowed material shares, by reference.
 *
 * One set rather than one per material, for the same reason the fog's are
 * shared: they change once per frame and a single assignment reaches all of
 * them.
 */
export function createShadowUniforms(): ShadowUniforms {
  return {
    sunShadowMap: { value: null },
    sunShadowMatrices: { value: Array.from({ length: MAX_CASCADES }, () => new Matrix4()) },
    sunShadowSplits: { value: new Array<number>(MAX_CASCADES).fill(0) },
    sunShadowCount: { value: 0 },
    sunShadowTexel: { value: new Vector2(1 / 2048, 1 / 2048) },
    sunShadowRadius: { value: new Array<number>(MAX_CASCADES).fill(1) },
    sunShadowFade: { value: new Vector2(1e9, 0) },
    sunShadowStrength: { value: 0 },
    sunShadowTransition: { value: 0.1 },
  };
}

/**
 * The one set every shadowed material in the scene binds.
 *
 * A singleton, because a level has one sun: the atlas, the cascade matrices and
 * the splits change once per frame and reach every material through the same
 * objects, which is what keeps a ninety-thousand-instance map to one assignment
 * rather than one per batch.
 */
// 中文：全局共享阴影 uniform（单太阳）。
export const sunShadowUniforms = createShadowUniforms();

/**
 * Which instance the singleton above currently describes.
 *
 * There is normally one, but not always: React's strict mode builds the whole
 * viewport twice on mount, and a controller torn down after its replacement has
 * configured itself would otherwise reset the live one's shadows to nothing on
 * its way out. Ownership makes the last writer the only one allowed to clear.
 */
let owner: SunShadow | null = null;

/**
 * Declared beside `main`, and the sampler with them.
 *
 * `sunShadowStrength` is what makes this safe to compile into a material that
 * may never get an atlas: at zero every branch below returns one, so a map
 * drawn under the editor rig pays a compare and nothing else.
 */
export const SHADOW_UNIFORMS = /* glsl */ `
	uniform sampler2D sunShadowMap;
	uniform mat4 sunShadowMatrices[ ${MAX_CASCADES} ];
	uniform float sunShadowSplits[ ${MAX_CASCADES} ];
	uniform float sunShadowRadius[ ${MAX_CASCADES} ];
	uniform int sunShadowCount;
	uniform vec2 sunShadowTexel;
	uniform vec2 sunShadowFade;
	uniform float sunShadowStrength;
	uniform float sunShadowTransition;

	// Nine taps on a rotated grid. The rotation is per fragment and derived from
	// its own position, so the pattern does not line up with the geometry -- an
	// unrotated 3x3 on axis-aligned boxes puts a visible staircase on every
	// shadow edge in a map made entirely of axis-aligned boxes.
	float sunShadowTap( vec3 coord, float radius ) {
		float angle = fract( sin( dot( gl_FragCoord.xy, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ) * 6.2831853;
		vec2 rotation = vec2( cos( angle ), sin( angle ) );
		float lit = 0.0;
		for ( int x = -1; x <= 1; x ++ ) {
			for ( int y = -1; y <= 1; y ++ ) {
				vec2 offset = vec2( float( x ), float( y ) ) * radius;
				offset = vec2( offset.x * rotation.x - offset.y * rotation.y, offset.x * rotation.y + offset.y * rotation.x );
				float depth = texture2D( sunShadowMap, coord.xy + offset * sunShadowTexel ).r;
				lit += step( coord.z, depth );
			}
		}
		return lit / 9.0;
	}

	float sunShadowAt( int cascade, vec3 world, float bias ) {
		vec4 coord = sunShadowMatrices[ cascade ] * vec4( world, 1.0 );
		coord.xyz /= coord.w;
		// Outside its own cascade a fragment is unshadowed rather than clamped:
		// the atlas' neighbouring tile is a different cascade entirely, and
		// clamping would smear one across the other.
		if ( coord.x < 0.0 || coord.x > 1.0 || coord.y < 0.0 || coord.y > 1.0 || coord.z > 1.0 ) return 1.0;
		return sunShadowTap( vec3( coord.xy, coord.z - bias ), sunShadowRadius[ cascade ] );
	}

	float sunShadow( vec3 world, float viewDepth, float slope ) {
		if ( sunShadowStrength <= 0.0 ) return 1.0;
		float bias = ${DEPTH_BIAS.toFixed(6)} + ${SLOPE_BIAS.toFixed(6)} * slope;
		float shadow = 1.0;
		for ( int cascade = 0; cascade < ${MAX_CASCADES}; cascade ++ ) {
			if ( cascade >= sunShadowCount ) break;
			if ( viewDepth > sunShadowSplits[ cascade ] ) continue;
			shadow = sunShadowAt( cascade, world, bias );
			// Unreal fades one cascade into the next over the last part of its
			// range rather than switching, which is what keeps the seam off a
			// long floor. The blend is against the coarser neighbour, so it
			// costs a second lookup only inside the band.
			float previous = cascade == 0 ? 0.0 : sunShadowSplits[ cascade - 1 ];
			float span = sunShadowSplits[ cascade ] - previous;
			float into = ( viewDepth - previous ) / max( span, 1e-4 );
			if ( into > 1.0 - sunShadowTransition && cascade + 1 < sunShadowCount ) {
				float blend = ( into - ( 1.0 - sunShadowTransition ) ) / max( sunShadowTransition, 1e-4 );
				shadow = mix( shadow, sunShadowAt( cascade + 1, world, bias ), clamp( blend, 0.0, 1.0 ) );
			}
			break;
		}
		// And the whole thing fades out at the far end of the shadow distance,
		// so geometry does not step from shadowed to lit at a hard line.
		float fade = clamp( ( viewDepth - sunShadowFade.x ) * sunShadowFade.y, 0.0, 1.0 );
		return mix( mix( 1.0, shadow, sunShadowStrength ), 1.0, fade );
	}
`;

/**
 * Where the shadow is applied: to the direct lighting, and to nothing else.
 *
 * Unreal shadows the sun and leaves the sky light to the ambient occlusion, and
 * so does this. There is exactly one directional light in the scene under a sky
 * preset -- the editor rig's fill is turned down to nothing rather than removed
 * -- so dimming all of the direct response is dimming the sun.
 *
 * The anchor is the include rather than the line inside it, and that is not a
 * detail: three resolves `#include` *after* `onBeforeCompile` runs, so a patch
 * aimed at anything the chunk expands to silently matches nothing and the
 * material compiles perfectly with no shadow in it. Which is exactly what the
 * first version of this did.
 *
 * The slope term is `tan` of the angle between the surface and the light,
 * clamped: a surface almost edge-on to the sun spans many depth values within
 * one shadow texel, and biasing by a constant either acnes there or eats the
 * contact shadow everywhere else.
 */
export const SHADOW_LIGHT_ANCHOR = "#include <lights_fragment_begin>";

export const SHADOW_LIGHT_FRAGMENT = /* glsl */ `
	#include <lights_fragment_begin>
	#if ( NUM_DIR_LIGHTS > 0 ) && defined( RE_Direct )
	{
		float sunFacing = clamp( dot( geometryNormal, directionalLights[ 0 ].direction ), 0.0, 1.0 );
		float sunSlope = clamp( sqrt( max( 1.0 - sunFacing * sunFacing, 0.0 ) ) / max( sunFacing, 0.05 ), 0.0, 4.0 );
		float sunShadowing = sunShadow( vSurfaceWorld, vSurfaceDepth, sunSlope );
		reflectedLight.directDiffuse *= sunShadowing;
		reflectedLight.directSpecular *= sunShadowing;
	}
	#endif
`;

// 中文：向材质注入级联阴影采样；sunShadowStrength 为 0 时退化为无阴影。
export function applySunShadow(shader: { fragmentShader: string }): void {
  shader.fragmentShader = shader.fragmentShader
    .replace("void main() {", SHADOW_UNIFORMS + "\nvoid main() {")
    .replace(SHADOW_LIGHT_ANCHOR, SHADOW_LIGHT_FRAGMENT);
}

/** One cascade: the camera it is drawn from and where it sits in the atlas. */
interface Cascade {
  camera: OrthographicCamera;
  viewport: Vector4;
  /** View distance this cascade covers out to, in scene metres. */
  far: number;
}

// 中文：级联阴影控制器：分配图集、拟合各级并通过 uniform 发布。
export class SunShadow {
  private target: WebGLRenderTarget | null = null;
  private cascades: Cascade[] = [];
  private resolution = 0;
  private settings: EnvironmentSunShadow | null = null;
  readonly uniforms = sunShadowUniforms;
  /** Depth only, and no colour: the atlas has a colour attachment nobody reads. */
  private readonly depthOnly = new MeshBasicMaterial({ colorWrite: false });
  private readonly corners = Array.from({ length: 8 }, () => new Vector3());
  private readonly centre = new Vector3();
  private readonly lightUp = new Vector3();
  private readonly lightDirection = new Vector3();
  private readonly eye = new Vector3();
  private readonly scratch = new Vector3();
  private readonly extent = new Vector3();
  private readonly cameraWorld = new Matrix4();
  private readonly lightView = new Matrix4();
  private readonly tileMatrix = new Matrix4();
  private readonly previousViewport = new Vector4();
  private readonly previousScissor = new Vector4();

  /**
   * Adopt one level's shadow setup at one atlas resolution.
   *
   * A null setup, a light that casts nothing, or a shadow distance of zero all
   * mean the same thing and are all real: 乌云's sun is `bCanMoveWhenStationary`
   * with a 50-metre distance, and a level that stated none at all would be
   * asking for no dynamic shadow whatsoever.
   */
  // 中文：读取关卡阴影参数（距离、层级数、过渡/淡出）与图集分辨率。
  configure(settings: EnvironmentSunShadow | null, resolution: number): void {
    const wanted = settings && settings.casts && settings.distance > 0 ? settings : null;
    const size = wanted && resolution > 0 ? resolution : 0;
    const count = wanted ? Math.min(MAX_CASCADES, Math.max(1, Math.round(wanted.cascades))) : 0;
    if (size !== this.resolution) {
      this.release();
      this.resolution = size;
      if (size > 0) this.allocate(size);
    }
    this.settings = wanted;
    owner = this;
    this.uniforms.sunShadowCount.value = this.target ? count : 0;
    this.uniforms.sunShadowStrength.value = this.target && count > 0 ? 1 : 0;
    this.uniforms.sunShadowTransition.value = wanted
      ? Math.min(0.9, Math.max(0, wanted.transitionFraction))
      : 0.1;
    this.cascades = this.cascades.slice(0, count);
    while (this.cascades.length < count) {
      this.cascades.push({ camera: new OrthographicCamera(-1, 1, 1, -1, 0.1, 100), viewport: new Vector4(), far: 0 });
    }
    if (!this.target || count === 0) return;
    // Two by two, which is what four cascades want and what three fit into with
    // one tile spare.
    const tile = size / 2;
    this.cascades.forEach((cascade, index) => {
      cascade.viewport.set((index % 2) * tile, Math.floor(index / 2) * tile, tile, tile);
    });
    this.uniforms.sunShadowTexel.value.set(1 / size, 1 / size);
  }

  get active(): boolean {
    return this.target !== null && this.cascades.length > 0 && this.settings !== null;
  }

  private allocate(size: number): void {
    const target = new WebGLRenderTarget(size, size, { depthBuffer: true, stencilBuffer: false });
    const depth = new DepthTexture(size, size, UnsignedIntType);
    // Nearest, and deliberately: the comparison is per texel, and a filtered
    // depth is a distance at which nothing stands.
    depth.minFilter = NearestFilter;
    depth.magFilter = NearestFilter;
    target.depthTexture = depth;
    this.target = target;
    this.uniforms.sunShadowMap.value = depth;
  }

  /**
   * Where each cascade ends, in scene metres.
   *
   * Unreal spaces its splits by raising the fraction along the range to
   * `CascadeDistributionExponent`, so a higher exponent packs the cascades
   * nearer the eye. 晴天's 4 over 91 metres puts the first split at about a
   * third of a metre and the last three inside the final sixty.
   */
  private splitAt(index: number, count: number, distance: number): number {
    const exponent = Math.max(1, this.settings?.distributionExponent ?? 3);
    return distance * Math.pow((index + 1) / count, exponent);
  }

  /**
   * Fit every cascade to the camera it will be seen from.
   *
   * `bounds` is the map's own extent, which decides how far back towards the
   * sun the light's near plane has to reach for a caster standing above the
   * cascade to be in it.
   */
  // 中文：按当前相机对每级做包围球拟合，并发布分割距离与模糊半径。
  update(camera: PerspectiveCamera, travel: Vector3, bounds: Box3 | null): void {
    if (!this.active || !this.settings) return;
    const distance = Math.min(this.settings.distance / CENTIMETRES_PER_METRE, camera.far);
    const count = this.cascades.length;
    const direction = this.lightDirection.copy(travel).normalize();
    // Any vector not parallel to the light; the sun is never straight down in
    // this game, but a level could put it there.
    this.lightUp.set(0, 1, 0);
    if (Math.abs(direction.y) > 0.99) this.lightUp.set(0, 0, 1);
    const casterDepth = bounds && !bounds.isEmpty()
      ? bounds.getSize(this.extent).length()
      : DEFAULT_CASTER_DEPTH;

    let near = camera.near;
    for (let index = 0; index < count; index += 1) {
      const cascade = this.cascades[index];
      const far = this.splitAt(index, count, distance);
      cascade.far = far;
      const radius = this.sphereFor(camera, near, far);
      this.fit(cascade, radius, direction, casterDepth);
      this.uniforms.sunShadowSplits.value[index] = far;
      // A texel of this cascade, in metres, times the penumbra the sun's own
      // angular size implies over the distance the cascade covers.
      const metresPerTexel = (radius * 2) / this.resolution;
      const penumbra = Math.tan((this.settings.sourceAngle * Math.PI) / 360) * far;
      this.uniforms.sunShadowRadius.value[index] = Math.min(
        4,
        Math.max(PENUMBRA_TEXELS, penumbra / Math.max(metresPerTexel, 1e-4)),
      );
      // Published here rather than while drawing: the matrix is a property of
      // the fit, and computing it beside the fit is what makes the fit
      // checkable without a GPU to draw with.
      this.publish(index, cascade);
      near = far;
    }
    const fadeStart = distance * (1 - Math.min(1, Math.max(0, this.settings.fadeoutFraction)) * 0.5);
    this.uniforms.sunShadowFade.value.set(fadeStart, 1 / Math.max(distance - fadeStart, 1e-3));
  }

  /**
   * The bounding sphere of one slice of the view frustum.
   *
   * The centre is written into `this.centre` and the radius returned. Both are
   * computed from the slice's eight corners in world space, which is the only
   * fit that is invariant as the camera turns -- and invariance is the whole
   * point, because a cascade that resizes with the view crawls visibly along
   * every edge it draws.
   */
  private sphereFor(camera: PerspectiveCamera, near: number, far: number): number {
    const tangent = Math.tan((camera.fov * Math.PI) / 360);
    const aspect = camera.aspect;
    let index = 0;
    for (const depth of [near, far]) {
      const height = tangent * depth;
      const width = height * aspect;
      for (const sx of [-1, 1]) {
        for (const sy of [-1, 1]) {
          this.corners[index].set(sx * width, sy * height, -depth);
          index += 1;
        }
      }
    }
    this.cameraWorld.copy(camera.matrixWorld);
    this.centre.set(0, 0, 0);
    for (const corner of this.corners) {
      corner.applyMatrix4(this.cameraWorld);
      this.centre.add(corner);
    }
    this.centre.multiplyScalar(1 / this.corners.length);
    let radius = 0;
    for (const corner of this.corners) radius = Math.max(radius, corner.distanceTo(this.centre));
    return radius;
  }

  /** Point one cascade's camera at the sphere `sphereFor` just measured. */
  private fit(cascade: Cascade, radius: number, direction: Vector3, casterDepth: number): void {
    const camera = cascade.camera;
    const depth = radius * 2 + casterDepth;
    this.eye.copy(this.centre).addScaledVector(direction, -(radius + casterDepth));
    camera.position.copy(this.eye);
    camera.up.copy(this.lightUp);
    camera.lookAt(this.centre);
    camera.left = -radius;
    camera.right = radius;
    camera.top = radius;
    camera.bottom = -radius;
    camera.near = 0;
    camera.far = depth;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    // Snap the whole cascade to its own texel grid. Without this the map slides
    // under the shadow by a fraction of a texel every frame the camera moves,
    // and every shadow edge in the scene shimmers -- which is far more visible
    // than the half-texel of accuracy the snap gives up.
    const texels = this.resolution / 2;
    this.lightView.copy(camera.matrixWorldInverse);
    this.scratch.copy(this.centre).applyMatrix4(this.lightView);
    const unit = (radius * 2) / texels;
    const snappedX = Math.round(this.scratch.x / unit) * unit - this.scratch.x;
    const snappedY = Math.round(this.scratch.y / unit) * unit - this.scratch.y;
    camera.left -= snappedX;
    camera.right -= snappedX;
    camera.top -= snappedY;
    camera.bottom -= snappedY;
    camera.updateProjectionMatrix();
  }

  /**
   * Draw the cascades, then publish the matrices that read them back.
   *
   * The atlas is one texture with a tile per cascade, so each is drawn under a
   * scissor and each matrix carries its own tile's offset and scale -- which is
   * what lets nine taps in the shader address any cascade without a branch on
   * which texture to sample.
   */
  // 中文：将四块级联分别绘制到图集瓦片。
  render(renderer: WebGLRenderer, scene: Scene, layer: number): void {
    if (!this.active || !this.target) return;
    const previousTarget = renderer.getRenderTarget();
    const previousOverride = scene.overrideMaterial;
    // The viewport and the scissor are renderer state rather than target state:
    // `setViewport` writes the value the renderer will use from then on, for the
    // canvas as much as for a target. Leaving a cascade's tile behind draws the
    // whole frame into a quarter of the screen, which is exactly what happened
    // the first time this ran.
    const previousScissorTest = renderer.getScissorTest();
    renderer.getViewport(this.previousViewport);
    renderer.getScissor(this.previousScissor);
    scene.overrideMaterial = this.depthOnly;
    renderer.setRenderTarget(this.target);
    try {
      renderer.setScissorTest(false);
      renderer.clear(true, true, false);
      renderer.setScissorTest(true);
      for (const cascade of this.cascades) {
        const { x, y, z: width, w: height } = cascade.viewport;
        renderer.setViewport(x, y, width, height);
        renderer.setScissor(x, y, width, height);
        cascade.camera.layers.set(layer);
        renderer.render(scene, cascade.camera);
      }
    } finally {
      renderer.setViewport(this.previousViewport);
      renderer.setScissor(this.previousScissor);
      renderer.setScissorTest(previousScissorTest);
      renderer.setRenderTarget(previousTarget);
      scene.overrideMaterial = previousOverride;
    }
  }

  /** World to this cascade's tile of the atlas, in [0,1] on all three axes. */
  private publish(index: number, cascade: Cascade): void {
    const matrix = this.uniforms.sunShadowMatrices.value[index];
    const size = this.resolution;
    const { x, y, z: width, w: height } = cascade.viewport;
    matrix.set(
      0.5, 0, 0, 0.5,
      0, 0.5, 0, 0.5,
      0, 0, 0.5, 0.5,
      0, 0, 0, 1,
    );
    this.tileMatrix.set(
      width / size, 0, 0, x / size,
      0, height / size, 0, y / size,
      0, 0, 1, 0,
      0, 0, 0, 1,
    );
    matrix.premultiply(this.tileMatrix);
    matrix.multiply(cascade.camera.projectionMatrix);
    matrix.multiply(cascade.camera.matrixWorldInverse);
  }

  private release(): void {
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    this.target = null;
    this.uniforms.sunShadowMap.value = null;
  }

  dispose(): void {
    this.release();
    this.depthOnly.dispose();
    this.cascades = [];
    this.resolution = 0;
    this.settings = null;
    // Only if nothing else has taken the uniforms over; see `owner`.
    if (owner === this) {
      owner = null;
      this.uniforms.sunShadowStrength.value = 0;
      this.uniforms.sunShadowCount.value = 0;
    }
  }
}
