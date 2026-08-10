import { create } from "zustand";
import { persist } from "zustand/middleware";
import { defaultSurfaceFor, PAINT_BLOCK_DEFAULTS } from "../tools/imageMap/paintBlocks";
import { clamp01, clampByte, type PaintBlockSurface, type Rgb } from "../tools/imageMap/paintFormula";

/**
 * Measured paint surfaces, per ItemID.
 *
 * A block's paint behaviour is two numbers, and they come from different
 * places. The base colour is the block's own untinted colour, which the game
 * ships: it is the average of the part's diffuse, decoded by the texture baker
 * and handed here at boot by `setBaseColors`. The mask M -- how much of the
 * surface the dye can reach -- lives in a shader graph that is not in the
 * cooked data, so it stays hand-measured in `PAINT_BLOCK_DEFAULTS`.
 *
 * A user who works either out for another block should not have to retype it
 * every session, so overrides live here rather than in the dialog's component
 * state, and only the ones that differ from what the game says are kept.
 */
interface PaintBlockState {
  overrides: Record<number, PaintBlockSurface>;
  /** Base colours read off the baked textures; empty without them. */
  baseColors: Record<number, Rgb>;
  setBaseColors(bases: ReadonlyMap<number, Rgb>): void;
  /** What this block does with dye, before any override. */
  defaultFor(itemId: number): PaintBlockSurface;
  surfaceFor(itemId: number): PaintBlockSurface;
  /** Where `surfaceFor`'s base colour came from, for the UI to say so. */
  baseSource(itemId: number): PaintBaseSource;
  setSurface(itemId: number, surface: PaintBlockSurface): void;
  clearSurface(itemId: number): void;
  reset(): void;
}

/**
 * "game" is the block's own texture; "assumed" is the white a block gets when
 * the baked libraries are missing or the item draws nothing this app can read.
 */
export type PaintBaseSource = "override" | "game" | "assumed";

export function sanitizeSurface(value: unknown, fallback: PaintBlockSurface): PaintBlockSurface {
  const raw = (typeof value === "object" && value !== null ? value : {}) as { base?: unknown; mask?: unknown };
  const base = Array.isArray(raw.base) && raw.base.length >= 3
    ? ([clampByte(Number(raw.base[0])), clampByte(Number(raw.base[1])), clampByte(Number(raw.base[2]))] as Rgb)
    : ([...fallback.base] as Rgb);
  const mask = typeof raw.mask === "number" && Number.isFinite(raw.mask) ? clamp01(raw.mask) : fallback.mask;
  return { base, mask };
}

function sanitizeOverrides(value: unknown): Record<number, PaintBlockSurface> {
  if (typeof value !== "object" || value === null) return {};
  const out: Record<number, PaintBlockSurface> = {};
  for (const [key, entry] of Object.entries(value)) {
    const itemId = Number(key);
    if (!Number.isInteger(itemId) || itemId < 0 || itemId > 0xffff) continue;
    out[itemId] = sanitizeSurface(entry, defaultSurfaceFor(itemId));
  }
  return out;
}

function sameSurface(a: PaintBlockSurface, b: PaintBlockSurface): boolean {
  return a.mask === b.mask && a.base[0] === b.base[0] && a.base[1] === b.base[1] && a.base[2] === b.base[2];
}

/**
 * What a block does with dye before anyone overrides it.
 *
 * The base colour is the game's own, when the baked libraries could supply it;
 * the mask stays the shipped measurement either way, because it lives in a
 * shader graph that is not in the cooked data.
 */
function defaultSurface(baseColors: Record<number, Rgb>, itemId: number): PaintBlockSurface {
  const shipped = defaultSurfaceFor(itemId);
  const measured = baseColors[itemId];
  return measured ? { base: [...measured] as Rgb, mask: shipped.mask } : shipped;
}

export const usePaintBlockStore = create<PaintBlockState>()(
  persist(
    (set, get) => ({
      overrides: {},
      baseColors: {},
      // Never persisted: these are the game's own numbers, so a stale copy in
      // local storage would shadow a re-bake that corrected them.
      setBaseColors: (bases) => set({ baseColors: Object.fromEntries(bases) }),
      defaultFor: (itemId) => defaultSurface(get().baseColors, itemId),
      surfaceFor: (itemId) => get().overrides[itemId] ?? get().defaultFor(itemId),
      baseSource: (itemId) => (get().overrides[itemId] !== undefined
        ? "override"
        : get().baseColors[itemId] !== undefined ? "game" : "assumed"),
      setSurface: (itemId, surface) => set((state) => {
        const fallback = get().defaultFor(itemId);
        const clean = sanitizeSurface(surface, fallback);
        // An override equal to what the game says is not an override; dropping
        // it keeps a later re-bake from being shadowed forever.
        const next = { ...state.overrides };
        if (sameSurface(clean, fallback)) delete next[itemId];
        else next[itemId] = clean;
        return { overrides: next };
      }),
      clearSurface: (itemId) => set((state) => {
        const next = { ...state.overrides };
        delete next[itemId];
        return { overrides: next };
      }),
      reset: () => set({ overrides: {} }),
    }),
    {
      name: "map-engine.paint-blocks.v1",
      version: 1,
      partialize: (state) => ({ overrides: state.overrides }),
      merge: (persisted, current) => ({
        ...current,
        overrides: sanitizeOverrides((persisted as { overrides?: unknown } | null)?.overrides),
      }),
    },
  ),
);

/**
 * The paint surface of one block, as a hook.
 *
 * Both slices are subscribed to rather than read once: a base colour arrives
 * asynchronously when the baked libraries land, and an override can change
 * while a swatch is on screen.
 */
export function usePaintSurface(itemId: number): PaintBlockSurface {
  const overrides = usePaintBlockStore((state) => state.overrides);
  const baseColors = usePaintBlockStore((state) => state.baseColors);
  return overrides[itemId] ?? defaultSurface(baseColors, itemId);
}

/**
 * Every block that keeps part of its own colour under dye, as `[ItemID, M]`.
 *
 * This is what the renderer needs and all it needs: a block at M = 1 multiplies
 * its material by the dye and needs no entry, so the list is the handful of
 * exceptions rather than the whole catalog. Both the shipped measurements and
 * the user's own are included -- one number, one meaning, wherever it came from.
 */
export function partialDyeMasks(): [number, number][] {
  const state = usePaintBlockStore.getState();
  const itemIds = new Set([
    ...PAINT_BLOCK_DEFAULTS.map((block) => block.itemId),
    ...Object.keys(state.overrides).map(Number),
  ]);
  return [...itemIds]
    .map((itemId): [number, number] => [itemId, state.surfaceFor(itemId).mask])
    .filter(([, mask]) => mask < 1);
}
