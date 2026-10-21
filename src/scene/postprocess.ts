import { HalfFloatType, Vector2, WebGLRenderTarget, type Camera, type Scene, type WebGLRenderer } from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/examples/jsm/postprocessing/UnrealBloomPass.js";
import type { EnvironmentPostProcess } from "../api/contracts";
import { UnrealGlowPass, UnrealOutputPass } from "./unrealBloom";

// 中文：后处理链——编辑器柔光 Bloom 或游戏 Unreal glow + 调色输出。

/**
 * Only what is brighter than white blooms, and only a little.
 *
 * These are the *editor* rig's numbers, which is what the viewer looks like
 * with the game's own pipeline switched off. The effects materials are the
 * reason this pass exists: their colours are authored above white so that a
 * glow reads as light rather than as paint. But the game grades them through
 * auto-exposure and a bloom whose kernel is energy normalised, and a viewer at
 * fixed exposure has neither -- so the values are compressed where they are
 * read (`loadAssetMap`) and the pass itself is kept deliberately quiet. A wide,
 * strong bloom over sixty emissive markers is what turns a room into fog.
 *
 * The threshold sits just above white because the lighting rig keeps every lit
 * surface below one; only the emissives cross it.
 *
 * With the game pipeline on, none of this is used: the glow is six gaussians
 * with the level's own widths, and there is no threshold at all.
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
 * axis-aligned edges, and it is what the quality setting defaults to.
 */
const DEFAULT_SAMPLES = 4;

/** What the scene pass alone drew, before the post chain adds its own quads. */
// 中文：场景 pass 实际绘制量（后处理 quad 不计入）。
export interface SceneDrawStats {
  calls: number;
  triangles: number;
}

/**
 * The two knobs the post chain costs its frame time in.
 *
 * Both belong to allocations rather than to uniforms, which is why they arrive
 * together and are compared before anything is rebuilt: the sample count sizes
 * the scene target, and the scale sizes the five mips the bloom is blurred
 * across.
 */
// 中文：后处理的开销参数：MSAA 采样数与 bloom 链分辨率比例。
export interface PostQuality {
  /** Samples the scene target is multisampled at; zero for none. */
  samples: number;
  /** The bloom mip chain's resolution, as a fraction of the viewport. */
  bloomScale: number;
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
// 中文：在场景绘制后立即快照 renderer.info，避开后续全屏 pass 的污染。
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
 * The scene's output stage: straight to the canvas, or through the post chain.
 *
 * `EffectComposer` allocates half-float targets, and three skips tone mapping
 * in the material whenever it is drawing into a render target, so the HDR
 * values survive the scene pass intact and are graded once at the end.
 *
 * There are two chains, and which one is built is decided by whether a sky
 * preset's post-process settings have been handed over:
 *
 * - With them, the frame goes through Unreal's own stage -- the six-gaussian
 *   glow and the vignette, then the level's grading, film curve and exposure.
 *   This is the game's picture, and the whole of it is numbers the level
 *   states.
 * - Without them, the editor rig's quiet bloom and three's neutral curve, which
 *   is what this viewer looked like before any of that existed.
 *
 * Bloom stays a setting in both, because it is the one thing here with a real
 * per-frame cost. Turning it off in the game chain still leaves the vignette
 * and the curve, since neither is optional in the game either.
 */
// 中文：画面输出阶段：直接上屏或经 EffectComposer 链。
export class ScenePost {
  private composer: EffectComposer | null = null;
  private scenePass: ProbedRenderPass | null = null;
  private bloom: UnrealBloomPass | null = null;
  private glow: UnrealGlowPass | null = null;
  private output: UnrealOutputPass | null = null;
  private target: WebGLRenderTarget | null = null;
  private enabled = false;
  private bloomEnabled = true;
  private grading = true;
  private post: EnvironmentPostProcess | null = null;
  private quality: PostQuality = { samples: DEFAULT_SAMPLES, bloomScale: 1 };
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
    if (value) this.build();
    else this.release();
  }

  /**
   * Adopt one sky preset's post-process chain, or drop back to the editor rig.
   *
   * Switching between the two costs the whole chain, because they are different
   * passes rather than different uniforms. Changing preset within the game
   * chain does not: the glow reads its widths per frame, and only the output
   * pass has to recompile, which is one shader against the map's eighty.
   */
  setUnrealPost(post: EnvironmentPostProcess | null): void {
    const swapped = (post === null) !== (this.post === null);
    this.post = post;
    if (!this.enabled) return;
    if (swapped) {
      this.release();
      this.build();
      return;
    }
    if (post) {
      this.glow?.setPost(post);
      this.output?.setPost(post, this.grading);
    }
  }

  /**
   * Grade the frame through the level's correction, or only tone map it.
   *
   * The game's 校色 row. It costs the output pass a recompile -- the correction
   * is written into the shader as literals -- which is one shader against the
   * map's eighty, and only when the switch moves.
   */
  setColorGrading(value: boolean): void {
    if (value === this.grading) return;
    this.grading = value;
    if (this.post) this.output?.setPost(this.post, value);
  }

  /** Whether the glow runs; the rest of the chain is not a preference. */
  setBloomEnabled(value: boolean): void {
    if (value === this.bloomEnabled) return;
    this.bloomEnabled = value;
    this.glow?.setBloomEnabled(value);
    if (this.post === null && this.enabled) {
      // The editor chain has no vignette and no curve of its own, so with the
      // glow off there is nothing left for it to do.
      this.release();
      this.build();
    }
  }

  /** Whether anything at all has to be drawn through a composer. */
  private get wanted(): boolean {
    return this.post !== null || this.bloomEnabled;
  }

  /**
   * Adopt a new sample count or bloom resolution.
   *
   * Called before `setEnabled` so that switching bloom on builds the chain at
   * the quality that is wanted rather than at the last one and then again.
   * Nothing here is a uniform: the sample count is fixed when the target is
   * allocated, so changing it costs the chain, while the bloom's mips are only
   * resized -- which is the difference between the setting that stutters when
   * dragged and the one that does not.
   */
  setQuality(quality: PostQuality): void {
    const resample = quality.samples !== this.quality.samples;
    const rescale = quality.bloomScale !== this.quality.bloomScale;
    if (!resample && !rescale) return;
    this.quality = { ...quality };
    if (!this.enabled) return;
    if (resample) {
      this.release();
      this.build();
      return;
    }
    this.applyBloomSize();
  }

  // 中文：按当前设置重建整个后处理链。
  private build(): void {
    if (!this.wanted) return;
    this.measure();
    this.target = new WebGLRenderTarget(this.pixels.x, this.pixels.y, {
      type: HalfFloatType,
      samples: this.quality.samples,
    });
    const composer = new EffectComposer(this.renderer, this.target);
    this.scenePass = new ProbedRenderPass(this.scene, this.camera);
    composer.addPass(this.scenePass);
    if (this.post) {
      this.glow = new UnrealGlowPass(this.post);
      this.glow.setBloomEnabled(this.bloomEnabled);
      this.glow.setScale(this.quality.bloomScale);
      composer.addPass(this.glow);
      this.output = new UnrealOutputPass(this.post, this.grading);
      composer.addPass(this.output);
    } else {
      this.bloom = new UnrealBloomPass(this.bloomSize(), BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD);
      composer.addPass(this.bloom);
      composer.addPass(new OutputPass());
    }
    composer.setPixelRatio(this.renderer.getPixelRatio());
    composer.setSize(this.viewport.x, this.viewport.y);
    this.applyBloomSize();
    this.composer = composer;
  }

  /**
   * The resolution the glow is built at.
   *
   * Deliberately the viewport rather than the drawing buffer: a bloom is what a
   * blur kernel leaves behind, so it carries no detail that a pixel ratio above
   * one could resolve, and building it at CSS pixels is free quality. The scale
   * on top of that is the setting.
   */
  private bloomSize(): Vector2 {
    const scale = this.quality.bloomScale;
    return new Vector2(Math.max(1, this.viewport.x * scale), Math.max(1, this.viewport.y * scale));
  }

  /**
   * Re-size the mip chain after the composer has had its say.
   *
   * `EffectComposer.setSize` forwards the full drawing-buffer size to every
   * pass it holds, so the bloom has to be told again afterwards or the scale
   * would be undone by the next resize.
   */
  private applyBloomSize(): void {
    const size = this.bloomSize();
    this.bloom?.setSize(size.x, size.y);
    // The game's glow is sized from the viewport rather than from a scaled
    // copy of it, because its widths are quoted as a fraction of the screen: it
    // takes the scale itself and builds a smaller chain at the same widths.
    this.glow?.setSize(this.viewport.x, this.viewport.y);
    this.glow?.setScale(this.quality.bloomScale);
  }

  setSize(width: number, height: number): void {
    this.viewport.set(Math.max(1, width), Math.max(1, height));
    this.composer?.setPixelRatio(this.renderer.getPixelRatio());
    this.composer?.setSize(this.viewport.x, this.viewport.y);
    this.applyBloomSize();
  }

  // 中文：绘制一帧（后处理关闭时直接渲染场景）。
  render(): void {
    if (this.composer && this.enabled) this.composer.render();
    else this.renderer.render(this.scene, this.camera);
  }

  private release(): void {
    // The composer owns two half-float targets the size of the viewport and the
    // glow owns three per level, so dropping them is worth doing eagerly rather
    // than leaving them allocated against a toggle that may never come back on.
    this.composer?.dispose();
    this.bloom?.dispose();
    this.glow?.dispose();
    this.output?.dispose();
    this.target?.dispose();
    this.composer = null;
    this.scenePass = null;
    this.bloom = null;
    this.glow = null;
    this.output = null;
    this.target = null;
  }

  dispose(): void {
    this.release();
    this.enabled = false;
  }
}
