import {
  DepthTexture,
  MeshBasicMaterial,
  NearestFilter,
  UnsignedIntType,
  Vector2,
  WebGLRenderTarget,
  type PerspectiveCamera,
  type Scene,
  type WebGLRenderer,
} from "three";

/**
 * How much of the drawing buffer the depth prepass is drawn at, per axis.
 *
 * The buffer exists to be subtracted from another depth over a distance of
 * metres, so a half-resolution answer is off by a fraction of a pixel at the
 * silhouette of whatever is behind the surface -- and the surfaces reading it
 * are soft gradients, which is the one place that error cannot show. A quarter
 * of the fragments is what makes an extra pass over the map affordable at all.
 */
// 中文：深度预通道的分辨率倍率（每轴 0.5），用精度换一次满屏绘制的开销。
const DEPTH_SCALE = 0.5;

/**
 * The opaque scene's depth, drawn into a texture the translucent pass can read.
 *
 * A fragment cannot read the depth buffer it is writing, so a surface that
 * fades against the geometry behind it needs that geometry's depth to already
 * exist -- which is what this is. It draws the same scene, from the same
 * camera, with the translucent layers hidden by the caller, into a target whose
 * depth attachment is a texture rather than a renderbuffer.
 *
 * The colour attachment is unavoidable -- three always allocates one -- but
 * nothing reads it, so the override material writes no colour at all and the
 * pass costs a vertex transform and a depth test per fragment.
 *
 * It is deliberately not part of the post chain. `EffectComposer` owns targets
 * sized to the viewport and resolves multisampling into them; this one is
 * smaller, has no samples, and has to run before the scene pass rather than
 * after it.
 */
// 中文：把不透明场景的深度画进可采样纹理，供半透明表面做软过渡/遮挡。
export class SceneDepth {
  private target: WebGLRenderTarget | null = null;
  private enabled = false;
  private readonly pixels = new Vector2(1, 1);
  private readonly size = new Vector2(1, 1);
  /**
   * Depth only, and no colour.
   *
   * A masked surface loses its cut-out this way -- foliage writes the depth of
   * its whole card rather than of its leaves -- which is worth a pass that costs
   * nothing per fragment. The alternative is the scene's real materials, which
   * is the whole shading cost of the map a second time.
   */
  private readonly depthOnly = new MeshBasicMaterial({ colorWrite: false });

  get texture(): DepthTexture | null {
    return this.target?.depthTexture ?? null;
  }

  /** Drawing-buffer pixels, which is the space `gl_FragCoord.xy` is measured in. */
  get viewport(): Vector2 {
    return this.pixels;
  }

  /**
   * The buffer's own size, which is smaller.
   *
   * Anything reading this depth as an image rather than as a comparison -- the
   * ambient occlusion is the only one -- has to be built at the size that was
   * actually drawn, not at the size it will be sampled back in.
   */
  get resolution(): Vector2 {
    this.size.set(this.target?.width ?? 1, this.target?.height ?? 1);
    return this.size;
  }

  get active(): boolean {
    return this.enabled && this.target !== null;
  }

  setEnabled(value: boolean): void {
    if (value === this.enabled) return;
    this.enabled = value;
    if (!value) this.release();
  }

  /**
   * Size the target to the drawing buffer this depth will be sampled against.
   *
   * The uniform the shader divides `gl_FragCoord` by is the *drawing buffer's*
   * size rather than the target's: the sample is a normalized coordinate either
   * way, and taking it from the buffer being drawn keeps the scale factor above
   * out of the shader entirely.
   */
  // 中文：按绘制缓冲尺寸设置目标；实际深度纹理按 DEPTH_SCALE 缩小。
  setSize(width: number, height: number): void {
    this.pixels.set(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
    if (!this.enabled) return;
    const depthWidth = Math.max(1, Math.round(this.pixels.x * DEPTH_SCALE));
    const depthHeight = Math.max(1, Math.round(this.pixels.y * DEPTH_SCALE));
    if (this.target) {
      this.target.setSize(depthWidth, depthHeight);
      return;
    }
    const target = new WebGLRenderTarget(depthWidth, depthHeight, { depthBuffer: true, stencilBuffer: false });
    // Nearest, and deliberately: a depth is not a colour, and averaging the
    // two sides of a silhouette produces a distance at which nothing stands.
    const depth = new DepthTexture(depthWidth, depthHeight, UnsignedIntType);
    depth.minFilter = NearestFilter;
    depth.magFilter = NearestFilter;
    target.depthTexture = depth;
    this.target = target;
  }

  /**
   * Draw the scene's depth, with whatever the caller has already hidden hidden.
   *
   * The override material is set here rather than by the caller so that it is
   * always unset again, including when the draw throws.
   */
  // 中文：用覆盖材质只写深度地重绘场景；调用方已隐藏的图层仍不参与。
  render(renderer: WebGLRenderer, scene: Scene, camera: PerspectiveCamera): void {
    if (!this.enabled || !this.target) return;
    const previousTarget = renderer.getRenderTarget();
    const previousOverride = scene.overrideMaterial;
    scene.overrideMaterial = this.depthOnly;
    renderer.setRenderTarget(this.target);
    try {
      renderer.clear(true, true, false);
      renderer.render(scene, camera);
    } finally {
      scene.overrideMaterial = previousOverride;
      renderer.setRenderTarget(previousTarget);
    }
  }

  private release(): void {
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    this.target = null;
  }

  dispose(): void {
    this.release();
    this.depthOnly.dispose();
    this.enabled = false;
  }
}
