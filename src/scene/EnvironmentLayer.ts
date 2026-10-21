import {
  AdditiveBlending,
  BackSide,
  Color,
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  RED_GREEN_RGTC2_Format,
  Scene,
  SphereGeometry,
  SRGBColorSpace,
  type Camera,
  type Material,
  type Texture,
} from "three";
import type { EnvironmentGroundPreset, EnvironmentSkyPreset } from "../api/contracts";
import type { EnvironmentLibrary } from "../api/loadEnvironmentLibrary";
import { footprintOf, type Footprint, type MapGrid } from "../data/mapGrid";
import { DEPTH_PREPASS_LAYER } from "./actors/ActorBatch";
import { applyRotatedOrmChannels, applyTwoChannelNormals } from "./actors/ActorMaterial";
import { surfaceRepeats, waterRepeats } from "./environmentPreset";
import { applySurfaceFog, sceneFogFrom, sceneFogUniforms, FOG_SKY, FOG_UNIFORMS } from "./heightFog";
import { applyReflectionRange, reflectionRangeUniforms } from "./reflectionRange";
import { applySunShadow, sunShadowUniforms } from "./shadows/SunShadow";
import { applyAmbientOcclusion, ambientOcclusionUniforms } from "./ssao/AmbientOcclusion";
import { applySurfaceVaryings } from "./surfaceCommon";

// 中文：天空穹顶、地面与水面图层——纯装饰，不参与拾取与编辑。

/**
 * The sky and the ground the game would draw around this map.
 *
 * Neither is map data: a `.data` file stores two indices, and what they name
 * are cooked levels the baker has already reduced to one panorama and one
 * material each. So this layer is entirely additive -- it draws behind and
 * beneath everything else, is never raycast against, and putting it away
 * leaves the viewport exactly as it was.
 *
 * The dome is drawn without depth at all rather than at a great distance. A
 * sphere large enough to stay outside a map the camera can fly across would
 * also have to stay inside the far plane, and one that follows the camera
 * cannot be occluded by anything anyway: drawn first, writing no depth, it is
 * the background and every later surface simply covers it.
 */

/** Comfortably inside `PMREMGenerator.fromScene`'s default near and far planes. */
const DOME_RADIUS = 10;
const DOME_SEGMENTS = 48;
const DOME_RINGS = 32;
/** Before everything, so that what it draws is what the frame starts from. */
const DOME_RENDER_ORDER = -1000;

/**
 * How far the panorama is turned about the vertical, in degrees.
 *
 * The cooked sky sphere carries no yaw of its own -- the blueprint places it
 * unrotated and the material samples the panorama straight -- so where its sun
 * and its cloud bank sit relative to the map is decided entirely by which texel
 * column this dome calls zero. This viewer's and the game's disagreed by a
 * half turn, arrived at a quarter at a time against the game's own screenshots,
 * which is the only thing that can settle it.
 *
 * Rotating the *mesh* rather than the UV is deliberate and does exactly the
 * right amount: the gradient wash and the fog below read `vSkyDir`, which is
 * the dome's own object space, so a turn about the vertical moves the panorama
 * and leaves the horizon and the haze exactly where they were.
 *
 * Positive is counter-clockwise seen from above, which is the map's plan view:
 * three's positive rotation about +Y carries +Z to +X, and with X to the right
 * and Z down the page that runs anti-clockwise. Negate it to turn the other way.
 */
const DOME_YAW_DEGREES = 90;

/**
 * How far under the build plane the ground sits.
 *
 * Two centimetres, which is enough to leave the grid helper at -0.005 drawing
 * over it rather than inside it, and far too little to see under a block whose
 * own base is at zero.
 */
const GROUND_Y = -0.02;
/** The water surface is the build plane itself, which is where the game puts it. */
const WATER_Y = 0;
/** Far enough above the sheet to sort after it, far too little to see. */
const WAVE_LIFT = 0.001;

/**
 * How the sky sphere fills in what the panorama does not cover.
 *
 * The panoramas stop at the horizon, and what the game draws below it is the
 * material's own wash from `Horizon color` at the horizon to `Zenith Color`
 * away from it. It is not a small detail: it is most of the lower half of the
 * screen whenever a builder flies up to look down at their map, and 黄昏's
 * horizon colour is a bright pink the panorama contains nowhere.
 *
 * **`Horizon Falloff` is read as a softness, not as a power.** The shipped
 * values are 4.37, 17.15 and 10; as an exponent on `1 - |y|` the second would
 * confine that pink to a band about two degrees tall, and in the game it fills
 * everything below the horizon. Its reciprocal puts it where the game puts it.
 * The material's graph is stripped by cooking, so this is read off what the
 * game draws rather than off the formula.
 */
const SKY_GRADIENT_UNIFORMS = /* glsl */ `
	uniform vec3 skyZenith;
	uniform vec3 skyHorizon;
	uniform float skySoftness;
	uniform float skyGradient;
	varying vec3 vSkyDir;
	void main() {`;

const SKY_GRADIENT_FRAGMENT = /* glsl */ `
	vec3 skyDir = normalize( vSkyDir );
	// Full below the horizon, fading out over the first few degrees above it, so
	// the panorama's bottom row does not meet the wash on a straight line across
	// the frame. The game's own clouds sit on the horizon with their feet in the
	// haze, which is what this is.
	float skyWashAmount = 1.0 - smoothstep( 0.0, 0.07, skyDir.y );
	float skyBand = pow( clamp( 1.0 - abs( skyDir.y ), 0.0, 1.0 ), skySoftness );
	// Through the material's own colour, as the panorama already is: the sky
	// sphere's Overall Color multiplies everything it draws.
	vec3 skyWash = mix( skyZenith, skyHorizon, skyBand ) * diffuse;
	diffuseColor.rgb = mix( diffuseColor.rgb, skyWash, skyWashAmount * skyGradient );
	// And then the level's own height fog over all of it. The sky stands for
	// something unboundedly far away, so it takes the limit form: solid haze at
	// the horizon, thinning as the ray climbs out of the fog.
	diffuseColor.rgb = mix( diffuseColor.rgb, fogInscattering, fogOpacityAlong( skyDir ) );
`;

/** Where the sampled panorama has landed in `diffuseColor`, tint included. */
const SKY_GRADIENT_ANCHOR = "#include <map_fragment>";

/** The direction the fragment looks in: the dome is a sphere about the camera. */
const SKY_DIRECTION_VERTEX = /* glsl */ `
	varying vec3 vSkyDir;
	void main() {
		vSkyDir = position;`;

function disposeMaterial(material: Material | Material[]): void {
  for (const entry of Array.isArray(material) ? material : [material]) entry.dispose();
}

export class EnvironmentLayer {
  /**
   * The dome's geometry, with the panorama's own latitude range written into it.
   *
   * These textures are not full equirectangular panoramas. Every one of the
   * three spends its whole height on the sky the player can actually see, from
   * the zenith at the top edge to the *horizon* at the bottom one -- which is
   * why the cloud band sits in the lower third of the image. Mapped over a
   * whole sphere, as a real equirect would be, those clouds are dragged down to
   * the point directly underfoot.
   *
   * So `v` runs over the upper hemisphere alone, and the lower one is left to
   * run past the end of the image where the clamp holds it -- and where the
   * material's own wash takes over, see `SKY_GRADIENT_FRAGMENT`.
   *
   * The flip is folded into the same expression. Every texture this library
   * produces is a `CompressedTexture` or a `DataTexture`, and three forces
   * `flipY` off on both -- so the first row in memory, the top of the picture,
   * is sampled at `v = 0`, while a sphere's own UV puts `v = 1` at its zenith.
   */
  private readonly domeGeometry = EnvironmentLayer.buildDome();
  private readonly skyZenith = { value: new Color(1, 1, 1) };
  private readonly skyHorizon = { value: new Color(1, 1, 1) };
  private readonly skySoftness = { value: 1 };
  /** Zero until a preset with a wash is up, which makes the patch a no-op. */
  private readonly skyGradient = { value: 0 };
  /** One set of fog uniforms, shared with the map's own blocks. */
  private readonly fog = sceneFogUniforms;
  private readonly domeMaterial = new MeshBasicMaterial({
    side: BackSide,
    depthTest: false,
    depthWrite: false,
  });
  private readonly dome = new Mesh(this.domeGeometry, this.domeMaterial);
  private ground: Mesh | null = null;
  private water: Mesh | null = null;
  /** The caustics, added over the sheet rather than multiplied into it. */
  private waves: Mesh | null = null;
  private library: EnvironmentLibrary | null = null;
  private skyIndex: number | null = null;
  private groundIndex: number | null = null;
  private grid: MapGrid | null = null;

  constructor(private readonly scene: Scene) {
    this.dome.frustumCulled = false;
    this.dome.renderOrder = DOME_RENDER_ORDER;
    this.dome.visible = false;
    // Set once: `follow` moves the dome with the eye but never turns it.
    this.dome.rotation.y = (DOME_YAW_DEGREES * Math.PI) / 180;
    // Patched once rather than per preset: `skyGradient` is what turns it on,
    // so a preset without a wash costs a multiply by zero instead of a
    // recompile of the one program the dome ever uses.
    this.domeMaterial.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, {
        skyZenith: this.skyZenith,
        skyHorizon: this.skyHorizon,
        skySoftness: this.skySoftness,
        skyGradient: this.skyGradient,
      });
      Object.assign(shader.uniforms, this.fog.all);
      shader.vertexShader = shader.vertexShader.replace("void main() {", SKY_DIRECTION_VERTEX);
      shader.fragmentShader = shader.fragmentShader
        .replace("void main() {", FOG_UNIFORMS + FOG_SKY + SKY_GRADIENT_UNIFORMS)
        .replace(SKY_GRADIENT_ANCHOR, SKY_GRADIENT_ANCHOR + SKY_GRADIENT_FRAGMENT);
    };
    this.domeMaterial.customProgramCacheKey = () => "sky-dome";
    this.scene.add(this.dome);
  }

  // 中文：把全景图上半球映射到穹顶，穹顶 UV 的 v 覆盖 0..1（地平线以下被钳制）。
  private static buildDome(): SphereGeometry {
    const geometry = new SphereGeometry(DOME_RADIUS, DOME_SEGMENTS, DOME_RINGS);
    const uv = geometry.attributes.uv;
    // three gives `v = 1` at the zenith and `0.5` at the equator. Doubling the
    // distance from the zenith puts the image's bottom edge on the horizon and
    // sends everything below it past 1, where `ClampToEdgeWrapping` holds it.
    for (let index = 0; index < uv.count; index += 1) uv.setY(index, 2 * (1 - uv.getY(index)));
    uv.needsUpdate = true;
    return geometry;
  }

  /** The presets and their textures, or null once they are gone. */
  // 中文：切换贴图库与天空/地面预设索引（null 表示隐藏该层）。
  setLibrary(library: EnvironmentLibrary | null): void {
    if (this.library === library) return;
    this.library = library;
    this.rebuild();
  }

  /**
   * Draw these presets over this footprint; a null index puts that half away.
   *
   * The grid is the map's, so the ground covers exactly the cells that can be
   * built on -- which is what the game draws, and what makes the ground agree
   * with the build grid rather than float under a corner of it.
   *
   * Returns whether anything actually changed, because what the caller does
   * next -- relight, and regenerate a radiance map -- is far more expensive
   * than the comparison.
   */
  // 中文：应用预设索引并重建；参数未变时跳过返回 false。
  apply(sky: number | null, ground: number | null, grid: MapGrid): boolean {
    const unchanged = sky === this.skyIndex
      && ground === this.groundIndex
      && this.grid !== null
      && this.grid.x === grid.x
      && this.grid.y === grid.y;
    if (unchanged) return false;
    this.skyIndex = sky;
    this.groundIndex = ground;
    this.grid = { ...grid };
    this.rebuild();
    return true;
  }

  private rebuild(): void {
    this.buildSky();
    this.buildGround();
  }

  /** The sky preset currently drawn, for whoever needs to read its lighting. */
  get sky(): EnvironmentSkyPreset | null {
    if (this.skyIndex === null || !this.library) return null;
    return this.library.skies.get(this.skyIndex) ?? null;
  }

  /** Whether a sky is on screen, which is what the lighting keys off. */
  get skyVisible(): boolean {
    return this.dome.visible;
  }

  /** The panorama's own average colour, 0-255, or null when it ships none. */
  get skyAverage(): [number, number, number] | null {
    const sky = this.sky;
    return sky ? this.library?.averageByPath.get(sky.panorama) ?? null : null;
  }

  // 中文：构建天空穹顶材质：全景图 + 渐变洗色 + 高度雾补丁。
  private buildSky(): void {
    const sky = this.sky;
    const panorama = sky ? this.library?.byPath.get(sky.panorama) ?? null : null;
    // A preset whose panorama this browser cannot sample still has a colour --
    // the average the baker read out of the cooked chain -- and a dome in that
    // colour is a far better answer than a white one or none at all.
    const average = this.skyAverage;
    this.domeMaterial.map = panorama;
    // The wash rides on the panorama, so it is only meaningful when there is
    // one: without a texture the dome is already a flat colour everywhere.
    const gradient = panorama ? sky?.gradient ?? null : null;
    if (gradient) {
      this.skyZenith.value.setRGB(gradient.zenith[0], gradient.zenith[1], gradient.zenith[2]);
      this.skyHorizon.value.setRGB(gradient.horizon[0], gradient.horizon[1], gradient.horizon[2]);
      this.skySoftness.value = gradient.falloff > 0 ? 1 / gradient.falloff : 1;
    }
    this.skyGradient.value = gradient ? 1 : 0;
    // The fog belongs to the sky preset -- it is the level's, not the map's --
    // so it comes and goes with the dome.
    this.fog.set(sky?.fog && this.dome ? sceneFogFrom(sky.fog) : null);
    if (sky) {
      const tint = new Color().setRGB(sky.tint[0], sky.tint[1], sky.tint[2]);
      if (!panorama && average) {
        tint.multiply(new Color().setRGB(average[0] / 255, average[1] / 255, average[2] / 255, SRGBColorSpace));
      }
      this.domeMaterial.color.copy(tint);
    }
    this.domeMaterial.needsUpdate = true;
    this.dome.visible = sky !== null && (panorama !== null || average !== null);
  }

  // 中文：构建地面平面，尺寸对齐建造网格的覆盖率范围。
  private buildGround(): void {
    this.clearGround();
    const preset = this.groundIndex === null ? null : this.library?.grounds.get(this.groundIndex) ?? null;
    if (!preset || !this.grid) return;
    const placement = footprintOf(this.grid);
    const geometry = new PlaneGeometry(placement.width, placement.depth);
    this.ground = new Mesh(geometry, this.groundMaterial(preset, placement));
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.position.set(placement.centerX, GROUND_Y, placement.centerZ);
    // In the depth prepass, so that the occlusion has something for a block to
    // sit against and an effect card crossing the ground still fades. Not among
    // the shadow casters: a flat sheet across the whole map casts nothing and
    // would only ever self-shadow.
    this.ground.layers.enable(DEPTH_PREPASS_LAYER);
    // The pointer only ever resolves against the actor batches, but a plane
    // this large would still be walked by any future raycast against the scene.
    this.ground.raycast = () => {};
    this.scene.add(this.ground);
    if (preset.water) this.buildWater(preset, placement);
  }

  private groundMaterial(preset: EnvironmentGroundPreset, placement: Footprint): MeshStandardMaterial {
    const surface = preset.surface;
    // Metres per repeat, so the grass stays the same size on a 16 m map and a
    // 256 m one; see `surfaceRepeats` for why it is not a count over the whole
    // footprint, which is what this used to be and what left the ground a flat
    // green with no blade in it.
    const repeats = surfaceRepeats(placement, surface.uvTiling);
    const map = this.tiled(surface.diffuse, repeats);
    const normalMap = this.tiled(surface.normal, repeats);
    const orm = this.tiled(surface.orm, repeats);
    const average = this.library?.averageByPath.get(surface.diffuse) ?? null;
    const color = new Color().setRGB(surface.tint[0], surface.tint[1], surface.tint[2]);
    if (!map && average) {
      color.multiply(new Color().setRGB(average[0] / 255, average[1] / 255, average[2] / 255, SRGBColorSpace));
    }
    const material = new MeshStandardMaterial({
      color,
      map,
      normalMap,
      // One texture in three slots; three samples R, G and B from it, which is
      // exactly how the map is packed.
      aoMap: orm,
      roughnessMap: orm,
      metalnessMap: orm,
      roughness: 1,
      metalness: orm ? 1 : 0,
    });
    // The same two corrections the map's own surfaces need, for the same
    // reasons: BC5 keeps two channels of a normal, and one of the two ORM
    // packings has its channels rotated.
    const twoChannelNormals = normalMap?.format === RED_GREEN_RGTC2_Format;
    const rotatedOrm = orm !== null && surface.ormPacking === "RMO";
    material.onBeforeCompile = (shader) => {
      this.fogSurface(shader);
      // The ground takes the sun's shadows and the scene's occlusion exactly as
      // the blocks standing on it do -- a block casting onto open ground is the
      // most visible shadow in a UGC map, and it would land on nothing if the
      // plane were left out.
      Object.assign(shader.uniforms, sunShadowUniforms, ambientOcclusionUniforms, reflectionRangeUniforms);
      applySunShadow(shader);
      applyAmbientOcclusion(shader);
      // And the same reflection range: the ground is the largest surface in
      // any map, so a sky reflected across the whole of it at full strength is
      // the most visible form of the artefact that patch exists for.
      applyReflectionRange(shader);
      if (twoChannelNormals) shader.fragmentShader = applyTwoChannelNormals(shader.fragmentShader);
      if (rotatedOrm) shader.fragmentShader = applyRotatedOrmChannels(shader.fragmentShader);
    };
    material.customProgramCacheKey = () => `ground:${twoChannelNormals ? "bc5" : ""}${rotatedOrm ? "rmo" : ""}`;
    return material;
  }

  /**
   * Haze one of the preview's own surfaces with the level's height fog.
   *
   * The world position it needs comes from the same patch the map's blocks use,
   * so a ground plane and a block standing on it cannot end up measuring the
   * ray to the camera differently.
   */
  private fogSurface(shader: { vertexShader: string; fragmentShader: string; uniforms: Record<string, unknown> }): void {
    Object.assign(shader.uniforms, this.fog.all);
    applySurfaceVaryings(shader);
    applySurfaceFog(shader);
  }

  // 中文：构建水面与焦散层（焦散为叠加混合）。
  private buildWater(preset: EnvironmentGroundPreset, placement: Footprint): void {
    const water = preset.water;
    if (!water) return;
    const geometry = new PlaneGeometry(placement.width, placement.depth);
    const sheet = new MeshBasicMaterial({
      color: new Color().setRGB(water.color[0], water.color[1], water.color[2]),
      transparent: true,
      opacity: water.opacity,
      // The sheet must not occlude what is standing in it, and the ground it is
      // laid over is the whole point of its being see-through.
      depthWrite: false,
      side: DoubleSide,
    });
    sheet.onBeforeCompile = (shader) => this.fogSurface(shader);
    sheet.customProgramCacheKey = () => "water";
    this.water = new Mesh(geometry, sheet);
    this.water.rotation.x = -Math.PI / 2;
    this.water.position.set(placement.centerX, WATER_Y, placement.centerZ);
    this.water.raycast = () => {};
    this.scene.add(this.water);

    const wave = water.wave ? this.tiled(water.wave.texture, waterRepeats(placement, water.wave.tileMetres)) : null;
    if (!water.wave || !wave) return;
    // Added rather than blended: the ripples are bright on black and their
    // colour is authored above white, so what the game is describing is light
    // on the surface. Drawn as its own sheet because a `MeshBasicMaterial`
    // multiplies its map into its colour, which is exactly the thing that turns
    // this water black.
    this.waves = new Mesh(geometry.clone(), new MeshBasicMaterial({
      color: new Color().setRGB(water.wave.color[0], water.wave.color[1], water.wave.color[2]),
      map: wave,
      transparent: true,
      blending: AdditiveBlending,
      depthWrite: false,
      side: DoubleSide,
    }));
    this.waves.rotation.x = -Math.PI / 2;
    this.waves.position.set(placement.centerX, WATER_Y + WAVE_LIFT, placement.centerZ);
    this.waves.raycast = () => {};
    this.scene.add(this.waves);
  }

  /**
   * One of the library's textures, addressed the way its material addresses it.
   *
   * The repeat is written onto the texture rather than onto the material
   * because three keeps it there, and it is safe to do so here: every preset
   * that shares a map with another shares its tiling too -- 水面 and 水泥 are
   * the same ground material -- so no two presets can disagree about one.
   */
  private tiled(path: string, repeats: readonly [number, number] | number[]): Texture | null {
    if (!path) return null;
    const texture = this.library?.byPath.get(path) ?? null;
    if (!texture) return null;
    texture.repeat.set(repeats[0], repeats[1]);
    return texture;
  }

  /**
   * Keep the dome around the camera.
   *
   * It draws no depth and is never occluded, so its only job is to stay
   * centred: a dome left at the origin would be flown out of, and from outside
   * a back-faced sphere shows nothing at all.
   */
  // 中文：让穹顶随相机平移（不旋转），并把相机高度交给雾 uniform。
  follow(camera: Camera): void {
    // The camera's height is half of where every fog ray starts, so it is
    // carried in whether or not a dome is up: the ground is fogged too.
    this.dome.position.setFromMatrixPosition(camera.matrixWorld);
    this.fog.follow(this.dome.position.y);
  }

  private clearGround(): void {
    for (const mesh of [this.ground, this.water, this.waves]) {
      if (!mesh) continue;
      mesh.parent?.remove(mesh);
      mesh.geometry.dispose();
      disposeMaterial(mesh.material);
    }
    this.ground = null;
    this.water = null;
    this.waves = null;
  }

  // 中文：释放所有几何体、材质与纹理。
  dispose(): void {
    this.clearGround();
    this.dome.parent?.remove(this.dome);
    this.domeGeometry.dispose();
    this.domeMaterial.dispose();
    this.library = null;
  }
}
