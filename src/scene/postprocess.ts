import { HalfFloatType, Vector2, WebGLRenderTarget, type Camera, type Scene, type WebGLRenderer } from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";

/**
 * Only what is brighter than white blooms, and only a little.
 *
 * The effects materials are the reason this pass exists: their colours are
 * authored above white so that a glow reads as light rather than as paint. But
 * the game grades them through auto-exposure and a bloom whose kernel is energy
 * normalised, and a viewer at fixed exposure has neither -- so the values are
 * compressed where they are read (`loadAssetMap`) and the pass itself is kept
 * deliberately quiet. A wide, strong bloom over sixty emissive markers is what
 * turns a room into fog.
 *
 * The threshold sits just above white because the lighting rig keeps every lit
 * surface below one; only the emissives cross it.
 */
const BLOOM_THRESHOLD = 1;
const BLOOM_STRENGTH = 0.3;
const BLOOM_RADIUS = 0.3;

/**
 * Multisampling for the scene pass.
 *
 * `WebGLRenderer({ antialias: true })` only antialiases the default framebuffer,
 * and a composer never draws into it -- so switching bloom on used to cost every
 * edge in the map its coverage. Four samples is where the cost stops being free
 * and the benefit stops being obvious on this geometry, which is nearly all hard
 * axis-aligned edges.
 */
const SCENE_SAMPLES = 4;

/** What the scene pass alone drew, before the post chain adds its own quads. */
export interface SceneDrawStats {
  calls: number;
  triangles: number;
}

/**
 * A render pass that remembers what it drew.
 *
 * `renderer.info` is reset per `render` call, so by the time a composer chain
 * has finished it describes the last full-screen quad rather than the scene --
 * which is how the status bar came to report one draw call and one triangle for
 * a ninety-thousand-instance map. Reading it here, immediately after the scene
 * is drawn and before any post pass runs, is the only point where it means what
 * the status bar claims.
 */
class ProbedRenderPass extends RenderPass {
  readonly stats: SceneDrawStats = { calls: 0, triangles: 0 };

  render(
    renderer: WebGLRenderer,
    writeBuffer: WebGLRenderTarget,
    readBuffer: WebGLRenderTarget,
    deltaTime: number,
    maskActive: boolean,
  ): void {
    super.render(renderer, writeBuffer, readBuffer, deltaTime, maskActive);
    this.stats.calls = renderer.info.render.calls;
    this.stats.triangles = renderer.info.render.triangles;
  }
}

/**
 * The scene's output stage: straight to the canvas, or through bloom.
 *
 * `EffectComposer` allocates half-float targets, and three skips tone mapping
 * in the material whenever it is drawing into a render target, so the HDR
 * values survive the scene pass intact and are graded once at the end by
 * `OutputPass` -- which reads the tone mapping and colour space off the
 * renderer, so the two paths agree on everything except the glow.
 *
 * Bloom is a full-screen pass over several downsampled mips and is the one
 * thing here with a real per-frame cost, so it stays a setting, and turning it
 * off returns to the plain renderer rather than to a composer with a disabled
 * pass.
 */
export class ScenePost {
  private composer: EffectComposer | null = null;
  private scenePass: ProbedRenderPass | null = null;
  private bloom: UnrealBloomPass | null = null;
  private target: WebGLRenderTarget | null = null;
  private enabled = false;
  private readonly viewport = new Vector2(1, 1);
  private readonly pixels = new Vector2(1, 1);

  constructor(
    private readonly renderer: WebGLRenderer,
    private readonly scene: Scene,
    private readonly camera: Camera,
  ) {}

  get active(): boolean {
    return this.enabled && this.composer !== null;
  }

  /**
   * What the scene itself drew last frame.
   *
   * Without the composer the renderer's own counters already describe exactly
   * that, so they are read straight through.
   */
  get drawStats(): SceneDrawStats {
    if (this.scenePass && this.enabled) return this.scenePass.stats;
    return { calls: this.renderer.info.render.calls, triangles: this.renderer.info.render.triangles };
  }

  /**
   * The size to build targets at, taken from the renderer rather than
   * remembered.
   *
   * A composer built before anyone has called `setSize` used to come out one
   * pixel square and stay that way, because the owner's `resize` short-circuits
   * when the container has not changed -- which is exactly the case after the
   * renderer is rebuilt for a settings change. Asking the renderer removes the
   * ordering dependency: it already knows, and it is never wrong.
   */
  private measure(): void {
    this.renderer.getSize(this.viewport);
    this.renderer.getDrawingBufferSize(this.pixels);
    this.viewport.set(Math.max(1, this.viewport.x), Math.max(1, this.viewport.y));
    this.pixels.set(Math.max(1, this.pixels.x), Math.max(1, this.pixels.y));
  }

  setEnabled(value: boolean): void {
    if (value === this.enabled) return;
    this.enabled = value;
    if (!value) {
      this.release();
      return;
    }
    this.measure();
    this.target = new WebGLRenderTarget(this.pixels.x, this.pixels.y, {
      type: HalfFloatType,
      samples: SCENE_SAMPLES,
    });
    const composer = new EffectComposer(this.renderer, this.target);
    this.scenePass = new ProbedRenderPass(this.scene, this.camera);
    composer.addPass(this.scenePass);
    this.bloom = new UnrealBloomPass(this.viewport.clone(), BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD);
    composer.addPass(this.bloom);
    composer.addPass(new OutputPass());
    composer.setPixelRatio(this.renderer.getPixelRatio());
    composer.setSize(this.viewport.x, this.viewport.y);
    this.composer = composer;
  }

  setSize(width: number, height: number): void {
    this.viewport.set(Math.max(1, width), Math.max(1, height));
    this.composer?.setPixelRatio(this.renderer.getPixelRatio());
    this.composer?.setSize(this.viewport.x, this.viewport.y);
    this.bloom?.setSize(this.viewport.x, this.viewport.y);
  }

  render(): void {
    if (this.composer && this.enabled) this.composer.render();
    else this.renderer.render(this.scene, this.camera);
  }

  private release(): void {
    // The composer owns two half-float targets the size of the viewport and the
    // bloom pass owns five more, so dropping them is worth doing eagerly rather
    // than leaving them allocated against a toggle that may never come back on.
    this.composer?.dispose();
    this.bloom?.dispose();
    this.target?.dispose();
    this.composer = null;
    this.scenePass = null;
    this.bloom = null;
    this.target = null;
  }

  dispose(): void {
    this.release();
    this.enabled = false;
  }
}
