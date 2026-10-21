// 中文：基于版本号的离屏缓存失效机制（阴影/深度/AO 通道共用）。
export const RENDER_REVISION_AXES = [
  "camera",
  "geometry",
  "appearance",
  "viewport",
  "light",
] as const;

export type RenderRevisionAxis = typeof RENDER_REVISION_AXES[number];
export type CachedRenderPass = "shadow" | "depth" | "ao";

export interface RenderRevisions {
  camera: number;
  geometry: number;
  appearance: number;
  viewport: number;
  light: number;
}

const COMMON_PASS_DEPENDENCIES = [
  "camera",
  "geometry",
  "viewport",
] as const satisfies readonly RenderRevisionAxis[];

/**
 * Inputs sampled by each reusable offscreen pass.
 *
 * The current shadow and depth passes override every surface with a depth-only
 * material, so animated UVs, masks and material output cannot change them. AO
 * reads only that depth. Appearance keeps its own revision for future passes,
 * but deliberately does not invalidate any of these cached targets.
 *
 * AO and depth do not sample lighting; the shadow fit and projection do.
 */
export const RENDER_PASS_DEPENDENCIES: Readonly<Record<CachedRenderPass, readonly RenderRevisionAxis[]>> = {
  shadow: [...COMMON_PASS_DEPENDENCIES, "light"],
  depth: COMMON_PASS_DEPENDENCIES,
  ao: COMMON_PASS_DEPENDENCIES,
};

const ZERO_REVISIONS = (): RenderRevisions => ({
  camera: 0,
  geometry: 0,
  appearance: 0,
  viewport: 0,
  light: 0,
});

function copyRevisions(source: RenderRevisions): RenderRevisions {
  return { ...source };
}

/**
 * Revision-based cache state for shadow, depth and ambient-occlusion passes.
 *
 * Integration is deliberately two-phase: ask `shouldRender` immediately
 * before a pass, then call `markRendered` only after its target was populated
 * successfully. A thrown render therefore leaves the old stamp stale and the
 * next frame retries instead of treating a partial target as cached.
 */
// 中文：记录各输入域版本号，判断哪些离屏通道需要重绘。
export class RenderInvalidation {
  private readonly current: RenderRevisions = ZERO_REVISIONS();
  private readonly rendered: Record<CachedRenderPass, RenderRevisions | null> = {
    shadow: null,
    depth: null,
    ao: null,
  };

  get revisions(): RenderRevisions {
    return copyRevisions(this.current);
  }

  dependenciesOf(pass: CachedRenderPass): readonly RenderRevisionAxis[] {
    return RENDER_PASS_DEPENDENCIES[pass];
  }

  /** Increment one semantic input without changing any unrelated revision. */
  // 中文：只递增指定输入域，避免无关缓存失效。
  invalidate(axis: RenderRevisionAxis): void {
    this.current[axis] += 1;
  }

  invalidateCamera(): void { this.invalidate("camera"); }
  invalidateGeometry(): void { this.invalidate("geometry"); }
  invalidateAppearance(): void { this.invalidate("appearance"); }
  invalidateLight(): void { this.invalidate("light"); }

  /** A viewport resize recreates every screen-sized or camera-fitted target. */
  resized(): void {
    this.invalidate("viewport");
    this.invalidatePasses();
  }

  /** Resource identity changed; no render target from the old context is reusable. */
  contextChanged(): void {
    for (const axis of RENDER_REVISION_AXES) this.invalidate(axis);
    this.invalidatePasses();
  }

  /** Explicit all-input invalidation for renderer swaps or global settings changes. */
  invalidateAll(): void {
    for (const axis of RENDER_REVISION_AXES) this.invalidate(axis);
  }

  /**
   * Start one frame and optionally declare time-varying material output.
   * Geometry remains untouched; callers rebuild it only on geometry revision.
   */
  beginFrame(dynamicAppearance = false): void {
    if (dynamicAppearance) this.invalidateAppearance();
  }

  // 中文：比对渲染时的版本快照，判断该通道是否需重绘。
  shouldRender(pass: CachedRenderPass): boolean {
    const stamp = this.rendered[pass];
    if (!stamp) return true;
    return RENDER_PASS_DEPENDENCIES[pass].some((axis) => stamp[axis] !== this.current[axis]);
  }

  /** Record the exact dependency revisions visible after a successful pass. */
  // 中文：通道成功绘制后记录当前版本快照，用于下次比对。
  markRendered(pass: CachedRenderPass): void {
    this.rendered[pass] = copyRevisions(this.current);
  }

  /** Invalidate one target without pretending one of its semantic inputs changed. */
  invalidatePass(pass: CachedRenderPass): void {
    this.rendered[pass] = null;
  }

  invalidatePasses(): void {
    this.rendered.shadow = null;
    this.rendered.depth = null;
    this.rendered.ao = null;
  }
}
