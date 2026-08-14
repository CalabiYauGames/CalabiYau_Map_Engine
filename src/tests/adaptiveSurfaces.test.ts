import { describe, expect, it } from "vitest";
import type { PaintCandidate, Rgb } from "../tools/imageMap/paintFormula";
import { PLATE_ITEM_ID, PLATE_THICKNESS } from "../tools/imageMap/plate";
import {
  fitAdaptiveSurfaces,
  type AdaptiveSurfaceOptions,
  type AdaptiveVoxelBaseline,
} from "../tools/modelVoxel/adaptiveSurfaces";
import {
  voxelizeMesh,
  VOXEL_SURFACE,
  type ModelGeometry,
  type SurfaceMaterial,
  type VoxelField,
  type VoxelGridSize,
} from "../tools/modelVoxel/voxelize";

type Vec3 = [number, number, number];

interface FixtureOptions {
  materials?: readonly SurfaceMaterial[];
  size?: VoxelGridSize;
  cellSize?: Vec3;
  candidate?: PaintCandidate;
  alphaThreshold?: number;
}

const MATERIAL: SurfaceMaterial = { color: [220, 180, 140], opacity: 1, texture: null };
const PLATE: PaintCandidate = {
  itemId: PLATE_ITEM_ID,
  surface: { base: [255, 255, 255], mask: 1 },
};
const GRID: VoxelGridSize = { x: 8, y: 8, z: 6 };

function geometry(
  positions: readonly number[],
  extras: Partial<Pick<ModelGeometry, "uvs" | "vertexColors" | "materials">> = {},
): ModelGeometry {
  return {
    positions: Float32Array.from(positions),
    uvs: extras.uvs ?? null,
    vertexColors: extras.vertexColors ?? null,
    materials: extras.materials ?? null,
    triangleCount: positions.length / 9,
  };
}

function horizontalQuad(x0: number, y0: number, x1: number, y1: number, z: number): number[] {
  return [
    x0, y0, z, x1, y0, z, x1, y1, z,
    x0, y0, z, x1, y1, z, x0, y1, z,
  ];
}

function baselineFrom(field: VoxelField): AdaptiveVoxelBaseline {
  const labels = new Int32Array(field.kind.length).fill(-1);
  const rendered: Rgb[] = [];
  const colorLabels = new Map<string, number>();
  for (let index = 0; index < field.kind.length; index += 1) {
    if (field.kind[index] !== VOXEL_SURFACE) continue;
    const color: Rgb = [
      field.colors[index * 3],
      field.colors[index * 3 + 1],
      field.colors[index * 3 + 2],
    ];
    const key = color.join(",");
    let label = colorLabels.get(key);
    if (label === undefined) {
      label = rendered.length;
      colorLabels.set(key, label);
      rendered.push(color);
    }
    labels[index] = label;
  }
  return { labels, rendered };
}

function selectedCount(bitmap: Uint8Array): number {
  return bitmap.reduce((sum, value) => sum + value, 0);
}

function fixture(source: ModelGeometry, overrides: FixtureOptions = {}): {
  field: VoxelField;
  options: AdaptiveSurfaceOptions;
} {
  const materials = overrides.materials ?? [MATERIAL];
  const size = overrides.size ?? GRID;
  const cellSize = overrides.cellSize ?? [1, 1, 1];
  const alphaThreshold = overrides.alphaThreshold ?? -1;
  const field = voxelizeMesh(source, materials, size, { alphaThreshold, flipWinding: false });
  return {
    field,
    options: {
      geometry: source,
      materials,
      field,
      cellSize,
      origin: [0, 0, 0],
      span: [size.x * cellSize[0], size.y * cellSize[1], size.z * cellSize[2]],
      candidate: overrides.candidate ?? PLATE,
      mapping: "clip",
      alphaThreshold,
      flipWinding: false,
      baseline: baselineFrom(field),
    },
  };
}

describe("adaptive surface replacement", () => {
  it("only fits a gentle two-triangle bend when smooth shaping is enabled", () => {
    const gentleBend = geometry([
      1, 1, 3, 3, 1, 3, 3, 3, 3.08,
      1, 1, 3, 3, 3, 3.08, 1, 3, 3,
    ]);
    const { field, options } = fixture(gentleBend);

    expect(fitAdaptiveSurfaces({ ...options, enhanced: false })).toBeNull();
    const fitted = fitAdaptiveSurfaces({ ...options, enhanced: true });
    expect(fitted).not.toBeNull();
    expect(fitted?.count).toBe(1);
    expect(fitted?.colorSamples).toBe(field.surface);
  });

  it("claims only uniquely owned surface voxels and keeps a mixed seam excluded", () => {
    const accepted = horizontalQuad(1, 1, 3, 2, 3);
    const mixed = horizontalQuad(4, 1, 6, 2, 3);
    const fallbackTriangle = [
      5.1, 1.1, 3, 5.9, 1.1, 3, 5.9, 1.9, 3,
    ];
    const { options } = fixture(geometry([...accepted, ...mixed, ...fallbackTriangle]));

    const fitted = fitAdaptiveSurfaces(options);

    expect(fitted).not.toBeNull();
    expect(fitted?.count).toBe(1);
    expect(selectedCount(fitted!.removedVoxels)).toBe(2);
    expect(fitted?.colorSamples).toBe(2);
  });

  it("shapes uniform vertex colours and opaque textures", () => {
    const positions = horizontalQuad(1, 1, 3, 2, 3);
    const detailColors = new Uint8Array(positions.length).fill(192);
    const vertexColored = geometry(positions, {
      vertexColors: detailColors,
    });
    const vertexFitted = fitAdaptiveSurfaces(fixture(vertexColored).options);
    expect(vertexFitted).not.toBeNull();
    expect(vertexFitted?.colorSamples).toBe(2);

    const texture: SurfaceMaterial = {
      color: [255, 255, 255],
      opacity: 1,
      textureAlpha: false,
      texture: {
        pixels: Uint8ClampedArray.from([220, 180, 140, 255]),
        width: 1,
        height: 1,
        repeat: false,
      },
    };
    const textured = geometry(positions, { uvs: new Float32Array(12).fill(0.5) });
    const textureFitted = fitAdaptiveSurfaces(fixture(textured, {
      materials: [texture],
      alphaThreshold: 0,
    }).options);
    expect(textureFitted).not.toBeNull();
    expect(textureFitted?.colorSamples).toBe(2);
  });

  it("keeps alpha-tested textures and strongly varying vertex colours on the fallback path", () => {
    const positions = horizontalQuad(1, 1, 5, 3, 3);
    const texture: SurfaceMaterial = {
      color: [255, 255, 255],
      opacity: 1,
      texture: {
        pixels: Uint8ClampedArray.from([220, 180, 140, 255]),
        width: 1,
        height: 1,
        repeat: false,
      },
    };
    const textured = geometry(positions, { uvs: new Float32Array(12).fill(0.5) });
    expect(fitAdaptiveSurfaces(fixture(textured, {
      materials: [texture],
      alphaThreshold: 0,
    }).options)).toBeNull();

    const varied = Uint8Array.from([
      255, 255, 255, 0, 0, 0, 0, 0, 0,
      255, 255, 255, 0, 0, 0, 255, 255, 255,
    ]);
    expect(fitAdaptiveSurfaces(fixture(geometry(positions, { vertexColors: varied })).options)).toBeNull();
  });

  it("does not average away one high-contrast surface detail", () => {
    const large = fixture(
      geometry(horizontalQuad(1, 1, 11, 11, 2)),
      { size: { x: 12, y: 12, z: 4 } },
    );
    const detail = large.field.kind.findIndex((kind) => kind === VOXEL_SURFACE);
    expect(detail).toBeGreaterThanOrEqual(0);
    large.field.colors.fill(0, detail * 3, detail * 3 + 3);
    large.options.baseline = baselineFrom(large.field);

    expect(fitAdaptiveSurfaces(large.options)).toBeNull();
  });

  it("rejects Item 7 when its colour error is materially worse than the baseline", () => {
    const fixedBlackPlate: PaintCandidate = {
      itemId: PLATE_ITEM_ID,
      surface: { base: [0, 0, 0], mask: 0 },
    };
    const { options } = fixture(geometry(horizontalQuad(1, 1, 3, 2, 3)), {
      candidate: fixedBlackPlate,
    });

    expect(fitAdaptiveSurfaces(options)).toBeNull();

    const greyMaterial: SurfaceMaterial = { color: [100, 100, 100], opacity: 1, texture: null };
    const coarse = fixture(geometry(horizontalQuad(1, 1, 3, 2, 3)), {
      materials: [greyMaterial],
      candidate: fixedBlackPlate,
    });
    expect(fitAdaptiveSurfaces({ ...coarse.options, levels: 2 })).toBeNull();
  });

  it("rejects neutral or costly axis-aligned faces but accepts actor-neutral slopes", () => {
    const axis = fixture(geometry(horizontalQuad(1.2, 1.2, 1.8, 1.8, 1.8)), {
      size: { x: 4, y: 4, z: 4 },
    });
    expect(axis.field.surface).toBe(1);
    expect(fitAdaptiveSurfaces(axis.options)).toBeNull();

    const costlyAxis = fixture(geometry(horizontalQuad(1.2, 1.2, 1.8, 1.8, 1.8)), {
      size: { x: 4, y: 4, z: 4 },
      cellSize: [2, 1, 1],
    });
    expect(costlyAxis.field.surface).toBe(1);
    expect(fitAdaptiveSurfaces({ ...costlyAxis.options, maxSpan: 1 })).toBeNull();

    const slope = geometry([
      1.2, 1.2, 1.2, 1.8, 1.2, 1.8, 1.8, 1.8, 1.8,
      1.2, 1.2, 1.2, 1.8, 1.8, 1.8, 1.2, 1.8, 1.2,
    ]);
    const oblique = fixture(slope, {
      size: { x: 4, y: 4, z: 4 },
    });
    const fitted = fitAdaptiveSurfaces(oblique.options);

    expect(oblique.field.surface).toBe(1);
    expect(fitted).not.toBeNull();
    expect(fitted?.count).toBe(1);
    expect(fitted?.shapedFeatures).toBe(1);
    expect(selectedCount(fitted!.removedVoxels)).toBe(1);
  });

  it("accepts an oblique feature even when subdivision costs more actors", () => {
    const diagonal = geometry([
      2.1, 2.3, 2.1, 2.878, 2.3, 2.878, 2.878, 2.5, 2.878,
      2.1, 2.3, 2.1, 2.878, 2.5, 2.878, 2.1, 2.5, 2.1,
    ]);
    const { options } = fixture(diagonal, { size: { x: 6, y: 6, z: 6 } });
    const fitted = fitAdaptiveSurfaces({ ...options, maxSpan: 1 });

    expect(fitted).not.toBeNull();
    expect(fitted?.shapedFeatures).toBe(1);
    expect(fitted!.count).toBeGreaterThan(fitted!.colorSamples);
  });

  it("uses maxSpan for plate subdivision without making merge=false voxelize the face", () => {
    const { options } = fixture(geometry(horizontalQuad(1, 1, 6, 4, 3)));
    const unmerged = fitAdaptiveSurfaces({ ...options, merge: false, maxSpan: 0 });
    const cappedWithoutVoxelMerge = fitAdaptiveSurfaces({ ...options, merge: false, maxSpan: 2 });
    const capped = fitAdaptiveSurfaces({ ...options, merge: true, maxSpan: 2 });

    expect(unmerged?.count).toBe(1);
    expect(unmerged?.colorSamples).toBe(15);
    expect([...unmerged!.scales.slice(1, 3)].sort((a, b) => a - b)).toEqual([3, 5]);

    expect(cappedWithoutVoxelMerge?.count).toBe(6);
    expect(capped?.count).toBe(6);
    expect(capped?.colorSamples).toBe(15);
    let coveredArea = 0;
    for (let piece = 0; piece < capped!.count; piece += 1) {
      const width = capped!.scales[piece * 3 + 1];
      const height = capped!.scales[piece * 3 + 2];
      expect(width).toBeLessThanOrEqual(2);
      expect(height).toBeLessThanOrEqual(2);
      coveredArea += width * height;
    }
    expect(coveredArea).toBeCloseTo(15);
  });

  it("fits physical rectangles with non-uniform cells and rejects non-rectangular claim crops", () => {
    const cellSize: Vec3 = [2, 1, 1];
    const rectangle = fixture(geometry(horizontalQuad(1, 1, 3, 3, 3)), { cellSize });
    const fitted = fitAdaptiveSurfaces(rectangle.options);

    expect(fitted).not.toBeNull();
    expect(fitted?.count).toBe(1);
    expect(fitted?.scales[0]).toBeCloseTo(Math.min(...cellSize) / PLATE_THICKNESS);
    expect([...fitted!.scales.slice(1, 3)].sort((a, b) => a - b)).toEqual([2, 4]);

    const clippedCorner = [
      2.1, 2.1, 3, 2.9, 2.1, 3, 2.9, 2.9, 3,
    ];
    const clipped = fixture(
      geometry([...horizontalQuad(1, 1, 3, 3, 3), ...clippedCorner]),
      { cellSize },
    );
    expect(clipped.field.surface).toBe(4);
    expect(fitAdaptiveSurfaces(clipped.options)).toBeNull();
  });

  it("reports removed voxels and colour samples from the cells actually replaced", () => {
    const plate = horizontalQuad(1, 1, 4, 3, 3);
    const fallbackTriangle = [
      6.1, 1.1, 3, 6.9, 1.1, 3, 6.9, 1.9, 3,
    ];
    const { field, options } = fixture(geometry([...plate, ...fallbackTriangle]));

    const fitted = fitAdaptiveSurfaces(options);

    expect(field.surface).toBe(7);
    expect(fitted).not.toBeNull();
    expect(selectedCount(fitted!.removedVoxels)).toBe(6);
    expect(fitted?.colorSamples).toBe(6);
    expect(selectedCount(fitted!.removedVoxels)).toBe(fitted?.colorSamples);
    expect(fitted?.shapedFeatures).toBe(0);
  });
});
