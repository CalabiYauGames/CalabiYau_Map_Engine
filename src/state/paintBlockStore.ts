import { create } from "zustand";
import { persist } from "zustand/middleware";
import { defaultSurfaceFor } from "../tools/imageMap/paintBlocks";
import { clamp01, clampByte, type PaintBlockSurface, type Rgb } from "../tools/imageMap/paintFormula";

// 中文：涂装表面仓库——每个 ItemID 的基色与染料遮罩 M，含用户覆盖值。

/** Representative cooked material samples used only by authoring tools. */
// 中文：涂装表面状态：用户覆盖值、从烘焙贴图读到的基础色与查询方法。
interface PaintBlockState {
  overrides: Record<number, PaintBlockSurface>;
  /** Base colours read off the baked textures; empty without them. */
  baseColors: Record<number, Rgb>;
  materialSurfaces: Record<number, PaintBlockSurface>;
  setBaseColors(bases: ReadonlyMap<number, Rgb>): void;
  setMaterialSurfaces(surfaces: ReadonlyMap<number, PaintBlockSurface>): void;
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
// 中文：基色来源：用户覆盖、游戏贴图实测，或缺失时的白色假定。
export type PaintBaseSource = "override" | "game" | "assumed";

// 中文：将任意持久化值修剪为合法的颜色与遮罩。
export function sanitizeSurface(value: unknown, fallback: PaintBlockSurface): PaintBlockSurface {
  const raw = (typeof value === "object" && value !== null ? value : {}) as {
    base?: unknown; mask?: unknown; tint?: unknown; emissive?: unknown;
  };
  const base = Array.isArray(raw.base) && raw.base.length >= 3
    ? ([clampByte(Number(raw.base[0])), clampByte(Number(raw.base[1])), clampByte(Number(raw.base[2]))] as Rgb)
    : ([...fallback.base] as Rgb);
  const mask = typeof raw.mask === "number" && Number.isFinite(raw.mask) ? clamp01(raw.mask) : fallback.mask;
  const linear = (value: unknown, defaultValue: Rgb): Rgb =>
    Array.isArray(value) && value.length === 3
      && [value[0], value[1], value[2]]
        .every((channel) => typeof channel === "number" && Number.isFinite(Math.fround(channel)))
      ? [...value] as Rgb : [...defaultValue] as Rgb;
  return {
    base, mask,
    tint: linear(raw.tint, fallback.tint ?? [1, 1, 1]),
    emissive: linear(raw.emissive, fallback.emissive ?? [0, 0, 0]),
  };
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
  return a.mask === b.mask
    && a.base.every((value, i) => value === b.base[i])
    && (a.tint ?? [1, 1, 1]).every((value, i) => value === (b.tint ?? [1, 1, 1])[i])
    && (a.emissive ?? [0, 0, 0]).every((value, i) => value === (b.emissive ?? [0, 0, 0])[i]);
}

/** Cooked material samples take precedence over asset-free fallbacks. */
function defaultSurface(
  baseColors: Record<number, Rgb>, materialSurfaces: Record<number, PaintBlockSurface>, itemId: number,
): PaintBlockSurface {
  const material = materialSurfaces[itemId];
  if (material) return {
    ...material, base: [...material.base] as Rgb,
    tint: [...material.tint ?? [1, 1, 1]] as Rgb,
    emissive: [...material.emissive ?? [0, 0, 0]] as Rgb,
  };
  const shipped = defaultSurfaceFor(itemId);
  const measured = baseColors[itemId];
  return measured ? { base: [...measured] as Rgb, mask: shipped.mask } : shipped;
}

// 中文：涂装表面仓库；只持久化覆盖值，基础色每次启动重新读取。
export const usePaintBlockStore = create<PaintBlockState>()(
  persist(
    (set, get) => ({
      overrides: {},
      baseColors: {},
      materialSurfaces: {},
      // Never persisted: these are the game's own numbers, so a stale copy in
      // local storage would shadow a re-bake that corrected them.
      setBaseColors: (bases) => set({ baseColors: Object.fromEntries(bases), materialSurfaces: {} }),
      setMaterialSurfaces: (surfaces) => set({
        materialSurfaces: Object.fromEntries(surfaces),
        baseColors: Object.fromEntries([...surfaces].map(([id, surface]) => [id, surface.base])),
      }),
      defaultFor: (itemId) => defaultSurface(get().baseColors, get().materialSurfaces, itemId),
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
      name: "map-engine.paint-blocks.v2",
      version: 2,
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
// 中文：组件使用的单方块涂装表面钩子，会随基础色异步到达而刷新。
export function usePaintSurface(itemId: number): PaintBlockSurface {
  const overrides = usePaintBlockStore((state) => state.overrides);
  const baseColors = usePaintBlockStore((state) => state.baseColors);
  const materials = usePaintBlockStore((state) => state.materialSurfaces);
  return overrides[itemId] ?? defaultSurface(baseColors, materials, itemId);
}

/**
 * `usePaintSurface` for a block that may not be known.
 *
 * The 涂装 brush lands on whatever is clicked, and a mixed selection has no
 * one block either; those pickers have no surface to solve against.
 */
// 中文：可能未指定方块时的涂装表面；未指定时返回 null。
export function useOptionalPaintSurface(itemId: number | null): PaintBlockSurface | null {
  const surface = usePaintSurface(itemId ?? -1);
  return itemId === null ? null : surface;
}
