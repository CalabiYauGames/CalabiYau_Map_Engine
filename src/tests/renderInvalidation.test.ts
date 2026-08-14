import { describe, expect, it } from "vitest";
import {
  RENDER_PASS_DEPENDENCIES,
  RenderInvalidation,
  type CachedRenderPass,
} from "../scene/renderInvalidation";

const PASSES: readonly CachedRenderPass[] = ["shadow", "depth", "ao"];

function markAll(state: RenderInvalidation): void {
  for (const pass of PASSES) state.markRendered(pass);
}

function dirtyPasses(state: RenderInvalidation): CachedRenderPass[] {
  return PASSES.filter((pass) => state.shouldRender(pass));
}

describe("RenderInvalidation", () => {
  it("renders empty caches once and reuses them while the scene is static", () => {
    const state = new RenderInvalidation();
    expect(dirtyPasses(state)).toEqual(PASSES);

    state.markRendered("shadow");
    expect(dirtyPasses(state)).toEqual(["depth", "ao"]);
    state.markRendered("depth");
    state.markRendered("ao");
    expect(dirtyPasses(state)).toEqual([]);

    state.beginFrame(false);
    expect(dirtyPasses(state)).toEqual([]);
  });

  it("tracks independent light and common pass dependencies", () => {
    const state = new RenderInvalidation();
    markAll(state);

    state.invalidateLight();
    expect(dirtyPasses(state)).toEqual(["shadow"]);
    state.markRendered("shadow");

    state.invalidateCamera();
    expect(dirtyPasses(state)).toEqual(PASSES);
    markAll(state);
    state.invalidateGeometry();
    expect(dirtyPasses(state)).toEqual(PASSES);
    markAll(state);
    state.invalidateAppearance();
    expect(dirtyPasses(state)).toEqual([]);
  });

  it("tracks animated appearance without invalidating depth-derived passes", () => {
    const state = new RenderInvalidation();
    markAll(state);
    const initial = state.revisions;

    state.beginFrame(true);
    const first = state.revisions;
    expect(first.appearance).toBe(initial.appearance + 1);
    expect(first.geometry).toBe(initial.geometry);
    expect(dirtyPasses(state)).toEqual([]);

    state.beginFrame(true);
    expect(state.revisions.appearance).toBe(first.appearance + 1);
    expect(state.revisions.geometry).toBe(initial.geometry);
    expect(dirtyPasses(state)).toEqual([]);
  });

  it("invalidates every pass on resize while changing only viewport revision", () => {
    const state = new RenderInvalidation();
    markAll(state);
    const before = state.revisions;

    state.resized();
    expect(dirtyPasses(state)).toEqual(PASSES);
    expect(state.revisions).toEqual({ ...before, viewport: before.viewport + 1 });
  });

  it("invalidates every input and pass after a context replacement", () => {
    const state = new RenderInvalidation();
    markAll(state);
    const before = state.revisions;

    state.contextChanged();
    expect(dirtyPasses(state)).toEqual(PASSES);
    for (const axis of Object.keys(before) as Array<keyof typeof before>) {
      expect(state.revisions[axis]).toBe(before[axis] + 1);
    }
  });

  it("records a pass only after the caller explicitly marks success", () => {
    const state = new RenderInvalidation();
    state.markRendered("depth");
    state.invalidateCamera();
    expect(state.shouldRender("depth")).toBe(true);

    // A failed/omitted mark leaves the stale stamp in place for the retry.
    expect(state.shouldRender("depth")).toBe(true);
    state.markRendered("depth");
    expect(state.shouldRender("depth")).toBe(false);
    expect(state.shouldRender("shadow")).toBe(true);
    expect(state.shouldRender("ao")).toBe(true);
  });

  it("supports target-only invalidation without forging a scene revision", () => {
    const state = new RenderInvalidation();
    markAll(state);
    const before = state.revisions;

    state.invalidatePass("ao");
    expect(dirtyPasses(state)).toEqual(["ao"]);
    expect(state.revisions).toEqual(before);
    // Callers can inspect the fixed contract when wiring each pass.
    expect(RENDER_PASS_DEPENDENCIES.shadow).toContain("light");
    expect(RENDER_PASS_DEPENDENCIES.shadow).not.toContain("appearance");
    expect(RENDER_PASS_DEPENDENCIES.depth).not.toContain("light");
    expect(RENDER_PASS_DEPENDENCIES.depth).not.toContain("appearance");
    expect(RENDER_PASS_DEPENDENCIES.ao).not.toContain("light");
    expect(RENDER_PASS_DEPENDENCIES.ao).not.toContain("appearance");
  });
});
