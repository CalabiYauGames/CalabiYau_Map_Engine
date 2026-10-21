/**
 * Turn a mesh into a grid of coloured voxels.
 *
 * Pure and DOM-free so it can be tested and so it can run in a worker: decoding
 * a model file is `loadModel.ts`'s job, and everything here works on plain
 * typed arrays already expressed in *voxel index space*, where one unit is one
 * voxel and the grid runs from 0 to `size` on each axis.
 *
 * Two decisions are worth knowing about, because both were forced by what
 * models actually look like rather than by what is elegant.
 *
 * **Overlap is tested strictly, and every triangle is nudged along its own
 * normal first.** A surface exactly on a voxel boundary is the common case, not
 * the pathological one -- every axis-aligned model has six of them per box --
 * and a non-strict test marks the voxels on *both* sides of it, which doubles
 * the thickness of every flat wall and drags the wrong colour into the
 * neighbour. Strict alone is worse: a face flush with the grid then marks
 * neither side and the model comes out hollow where it was flattest. Together
 * they say the thing that is actually true: a boundary face belongs to the
 * voxel on its solid side.
 *
 * **Colour is accumulated in linear light and resolved once.** A voxel usually
 * collects several samples, and averaging display bytes is averaging a curve.
 * The dye solver downstream wants display bytes back, so the conversion happens
 * exactly twice: in on sampling, out on resolving.
 */

import type { Rgb } from "../imageMap/paintFormula";

// 中文：网格体素化——把三角网格光栅化成带颜色的体素场，可选填充内部。

// 中文：体素网格尺寸（X/Y/Z 方向的体素数）。
export interface VoxelGridSize {
  x: number;
  y: number;
  z: number;
}

/** What a voxel is. Interior voxels exist only when solid fill is asked for. */
export const VOXEL_EMPTY = 0;
export const VOXEL_SURFACE = 1;
export const VOXEL_INTERIOR = 2;

// 中文：体素场：类型字节、sRGB 颜色与表面/内部计数。
export interface VoxelField {
  size: VoxelGridSize;
  /** `VOXEL_EMPTY` / `VOXEL_SURFACE` / `VOXEL_INTERIOR`, one per voxel. */
  kind: Uint8Array;
  /** Resolved sRGB bytes, three per voxel; meaningless where the kind is empty. */
  colors: Uint8Array;
  surface: number;
  interior: number;
  /** Triangles skipped for having no area, and therefore no normal to aim by. */
  degenerate: number;
}

/** A decoded texture, as the straight RGBA bytes a canvas hands back. */
// 中文：已解码的贴图像：RGBA 像素、尺寸与平铺方式。
export interface TextureImage {
  pixels: Uint8ClampedArray;
  width: number;
  height: number;
  /** Tile the UVs; false clamps them to the edge. */
  repeat: boolean;
}

// 中文：表面材质：颜色、不透明度与可选贴图。
export interface SurfaceMaterial {
  /** The material's own colour, as sRGB display bytes. */
  color: Rgb;
  /** Multiplied into the texture's alpha before the cut-out test. */
  opacity: number;
  texture: TextureImage | null;
  /** False when an opaque material uses the texture alpha as a data channel. */
  textureAlpha?: boolean;
}

/**
 * A model as the voxelizer wants it: triangles, flattened.
 *
 * Positions are in voxel index space. Everything else is optional because
 * plenty of real files carry none of it -- an STL has no UVs, an OBJ often has
 * no materials, and a PLY usually has vertex colours instead of both.
 */
// 中文：展平后的三角网格：位置、UV、顶点色与材质索引。
export interface ModelGeometry {
  /** Nine floats per triangle: three vertices, x/y/z each. */
  positions: Float32Array;
  /** Six floats per triangle, or null. */
  uvs: Float32Array | null;
  /** Nine sRGB bytes per triangle, or null. */
  vertexColors: Uint8Array | null;
  /** One material index per triangle, or null for "everything is material 0". */
  materials: Uint16Array | null;
  triangleCount: number;
}

// 中文：体素化选项：透明阀值与被反射翻转的环绕方向。
export interface VoxelizeOptions {
  /**
   * Samples at or below this alpha place no voxel, 0-255.
   *
   * Negative disables the test, which is what "ignore transparency" means: a
   * character's hair card is a rectangle whose texture is 90% invisible, and
   * voxelizing the rectangle gives a slab instead of hair.
   */
  alphaThreshold: number;
  /**
   * The triangles are wound the other way round, so their normals point in.
   *
   * Not a guess about the model: the caller knows, because the orientation it
   * applied is a reflection -- Three.js is right-handed, Unreal is not, and the
   * change of basis between them has to flip an axis. Reflecting the
   * coordinates reverses every triangle's winding with them, and the nudge that
   * puts a boundary face on its solid side would then push it off.
   *
   * Passed rather than fixed by reordering the vertices because reordering
   * means rewriting the UVs and vertex colours too, which on a large model is
   * tens of megabytes to say one bit.
   */
  flipWinding?: boolean;
}

/**
 * How far a triangle is pushed along its own normal before it is rasterized.
 *
 * Small enough to be invisible at any resolution a map can hold -- a hundredth
 * of a voxel -- and large enough to survive the float32 the positions arrive
 * as.
 */
const NORMAL_NUDGE = 1 / 1024;

/* -------------------------------------------------------------------------- *
 * Colour space
 * -------------------------------------------------------------------------- */

/** sRGB byte -> linear, one entry per byte value. */
const SRGB_TO_LINEAR = new Float32Array(256);
for (let value = 0; value < 256; value += 1) {
  const channel = value / 255;
  SRGB_TO_LINEAR[value] = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function linearToSrgbByte(linear: number): number {
  const clamped = linear <= 0 ? 0 : linear >= 1 ? 1 : linear;
  const channel = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return Math.round(channel * 255);
}

/* -------------------------------------------------------------------------- *
 * Triangle / voxel overlap
 * -------------------------------------------------------------------------- */

/**
 * Separation on one axis, counting a projection that merely touches as apart.
 *
 * Used for the three box-face axes and the triangle's own plane, which are
 * exactly the tests that decide the boundary cases: a face flush with a grid
 * plane has zero extent along that axis and lands precisely on the neighbouring
 * voxel's near face, so "touching is not overlapping" is what keeps it out.
 */
function apart(min: number, max: number, radius: number): boolean {
  return min >= radius || max <= -radius;
}

/**
 * The same, counting a touch as overlap.
 *
 * The nine edge-cross axes have to be tested this way round. An edge parallel
 * to a box axis crosses to the zero vector, and the axis carries no information
 * at all: both the radius and every projection are zero, and the strict test
 * would read that as a separating axis and reject every axis-aligned triangle
 * there is.
 */
function looselyApart(min: number, max: number, radius: number): boolean {
  return min > radius || max < -radius;
}

/**
 * Whether a triangle overlaps the unit voxel whose centre is the origin.
 *
 * The Akenine-Möller test: three box-face axes, the triangle's own plane, and
 * the nine edge/axis cross products. Vertices arrive already translated so the
 * voxel centre is at the origin, which is what makes every projection a
 * comparison against the same half-extent.
 */
// 中文：三角面与单位体素的严格相交测试（Akenine-Möller 分离轴）。
function overlapsUnitVoxel(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
): boolean {
  const half = 0.5;

  // The three box-face axes: the triangle's own bounding box against the voxel.
  if (apart(Math.min(ax, bx, cx), Math.max(ax, bx, cx), half)) return false;
  if (apart(Math.min(ay, by, cy), Math.max(ay, by, cy), half)) return false;
  if (apart(Math.min(az, bz, cz), Math.max(az, bz, cz), half)) return false;

  // The triangle's plane against the voxel: the box's most extreme corner along
  // the normal has to fall on the far side of the plane for them to miss.
  const e0x = bx - ax, e0y = by - ay, e0z = bz - az;
  const e1x = cx - bx, e1y = cy - by, e1z = cz - bz;
  const nx = e0y * e1z - e0z * e1y;
  const ny = e0z * e1x - e0x * e1z;
  const nz = e0x * e1y - e0y * e1x;
  const reach = half * (Math.abs(nx) + Math.abs(ny) + Math.abs(nz));
  const distance = nx * ax + ny * ay + nz * az;
  if (apart(distance, distance, reach)) return false;

  const e2x = ax - cx, e2y = ay - cy, e2z = az - cz;
  // The nine edge-cross-axis tests. Crossing an edge with a box axis makes two
  // of the triangle's three vertices project onto the same value, so each test
  // only ever names the two that differ -- which two depends on the edge, and
  // getting that pairing wrong is a test that silently always passes.
  const axisTest = (u: number, v: number, first: number, second: number): boolean =>
    looselyApart(Math.min(first, second), Math.max(first, second), half * (Math.abs(u) + Math.abs(v)));

  // e0 = b - a: the odd vertex out is `c`, `c`, `a`.
  if (axisTest(e0z, e0y, e0z * ay - e0y * az, e0z * cy - e0y * cz)) return false;
  if (axisTest(e0z, e0x, -e0z * ax + e0x * az, -e0z * cx + e0x * cz)) return false;
  if (axisTest(e0y, e0x, e0y * bx - e0x * by, e0y * cx - e0x * cy)) return false;
  // e1 = c - b.
  if (axisTest(e1z, e1y, e1z * ay - e1y * az, e1z * cy - e1y * cz)) return false;
  if (axisTest(e1z, e1x, -e1z * ax + e1x * az, -e1z * cx + e1x * cz)) return false;
  if (axisTest(e1y, e1x, e1y * ax - e1x * ay, e1y * bx - e1x * by)) return false;
  // e2 = a - c.
  if (axisTest(e2z, e2y, e2z * ay - e2y * az, e2z * by - e2y * bz)) return false;
  if (axisTest(e2z, e2x, -e2z * ax + e2x * az, -e2z * bx + e2x * bz)) return false;
  if (axisTest(e2y, e2x, e2y * bx - e2x * by, e2y * cx - e2x * cy)) return false;

  return true;
}

/* -------------------------------------------------------------------------- *
 * Sampling
 * -------------------------------------------------------------------------- */

/**
 * Barycentric coordinates of the point on the triangle nearest `p`.
 *
 * Ericson's region test, written out. The nearest point rather than a plane
 * projection because a voxel's centre is routinely outside the triangle it
 * overlaps -- a triangle clipping one corner of a voxel is the normal case --
 * and a projection there lands outside the UV chart and samples the wrong part
 * of the texture atlas.
 */
// 中文：求三角形内离给定点最近的昆心坐标，用于采样贴图。
function closestBarycentric(
  px: number, py: number, pz: number,
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  out: Float64Array,
): void {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) { out[0] = 1; out[1] = 0; out[2] = 0; return; }

  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = abx * bpx + aby * bpy + abz * bpz;
  const d4 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0 && d4 <= d3) { out[0] = 0; out[1] = 1; out[2] = 0; return; }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    out[0] = 1 - v; out[1] = v; out[2] = 0;
    return;
  }

  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = abx * cpx + aby * cpy + abz * cpz;
  const d6 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0 && d5 <= d6) { out[0] = 0; out[1] = 0; out[2] = 1; return; }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    out[0] = 1 - w; out[1] = 0; out[2] = w;
    return;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    out[0] = 0; out[1] = 1 - w; out[2] = w;
    return;
  }

  const denominator = 1 / (va + vb + vc);
  const v = vb * denominator;
  const w = vc * denominator;
  out[0] = 1 - v - w; out[1] = v; out[2] = w;
}

function wrapCoordinate(value: number, extent: number, repeat: boolean): number {
  if (!repeat) return value < 0 ? 0 : value > extent - 1 ? extent - 1 : value;
  const wrapped = value % extent;
  return wrapped < 0 ? wrapped + extent : wrapped;
}

/**
 * Bilinear texture lookup, in linear light, with the alpha kept separate.
 *
 * `out` receives linear RGB followed by alpha in 0-1. Filtering rather than
 * nearest because one voxel usually spans many texels, and a nearest tap makes
 * the choice of which texel arbitrary.
 */
function sampleTexture(texture: TextureImage, u: number, v: number, out: Float64Array): void {
  const { pixels, width, height, repeat } = texture;
  // Image rows run downwards; UV runs upwards.
  const x = u * width - 0.5;
  const y = (1 - v) * height - 0.5;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  let red = 0;
  let green = 0;
  let blue = 0;
  let alpha = 0;
  for (let corner = 0; corner < 4; corner += 1) {
    const weight = (corner & 1 ? fx : 1 - fx) * (corner & 2 ? fy : 1 - fy);
    if (weight === 0) continue;
    const sx = wrapCoordinate(x0 + (corner & 1 ? 1 : 0), width, repeat);
    const sy = wrapCoordinate(y0 + (corner & 2 ? 1 : 0), height, repeat);
    const at = ((sy | 0) * width + (sx | 0)) * 4;
    red += SRGB_TO_LINEAR[pixels[at]] * weight;
    green += SRGB_TO_LINEAR[pixels[at + 1]] * weight;
    blue += SRGB_TO_LINEAR[pixels[at + 2]] * weight;
    alpha += (pixels[at + 3] / 255) * weight;
  }
  out[0] = red;
  out[1] = green;
  out[2] = blue;
  out[3] = alpha;
}

/* -------------------------------------------------------------------------- *
 * Voxelization
 * -------------------------------------------------------------------------- */

const WHITE_MATERIAL: SurfaceMaterial = { color: [255, 255, 255], opacity: 1, texture: null };

type MeshVoxelVisitor = (
  triangle: number,
  index: number,
  red: number,
  green: number,
  blue: number,
) => void;

/**
 * Visit every visible triangle/voxel hit using the exact raster rules shared by
 * colour voxelization and adaptive ownership. Keeping this as one traversal is
 * important: a seam cannot be a plate-owned voxel in one pass and a fallback
 * voxel in another because of a different nudge, alpha sample, or SAT edge.
 */
// 中文：逐三角面遍历其命中的体素，回调节点索引与采样颜色。
function forEachMeshVoxel(
  geometry: ModelGeometry,
  materials: readonly SurfaceMaterial[],
  size: VoxelGridSize,
  options: VoxelizeOptions,
  visit: MeshVoxelVisitor,
): number {
  const barycentric = new Float64Array(3);
  const texel = new Float64Array(4);
  const strideY = size.x;
  const strideZ = size.x * size.y;
  // `-n` is the solid side when the winding is outward, `+n` when it is not.
  const towardsSolid = options.flipWinding ? -1 : 1;
  let degenerate = 0;

  for (let triangle = 0; triangle < geometry.triangleCount; triangle += 1) {
    const at = triangle * 9;
    const material = materials[geometry.materials ? geometry.materials[triangle] : 0] ?? WHITE_MATERIAL;
    let ax = geometry.positions[at], ay = geometry.positions[at + 1], az = geometry.positions[at + 2];
    let bx = geometry.positions[at + 3], by = geometry.positions[at + 4], bz = geometry.positions[at + 5];
    let cx = geometry.positions[at + 6], cy = geometry.positions[at + 7], cz = geometry.positions[at + 8];

    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    const magnitude = Math.hypot(nx, ny, nz);
    if (!(magnitude > 0)) { degenerate += 1; continue; }
    const shift = (towardsSolid * NORMAL_NUDGE) / magnitude;
    const sx = -nx * shift, sy = -ny * shift, sz = -nz * shift;
    ax += sx; ay += sy; az += sz;
    bx += sx; by += sy; bz += sz;
    cx += sx; cy += sy; cz += sz;

    const lowX = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const highX = Math.min(size.x - 1, Math.floor(Math.max(ax, bx, cx)));
    const lowY = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const highY = Math.min(size.y - 1, Math.floor(Math.max(ay, by, cy)));
    const lowZ = Math.max(0, Math.floor(Math.min(az, bz, cz)));
    const highZ = Math.min(size.z - 1, Math.floor(Math.max(az, bz, cz)));
    if (lowX > highX || lowY > highY || lowZ > highZ) continue;

    for (let z = lowZ; z <= highZ; z += 1) {
      const centreZ = z + 0.5;
      for (let y = lowY; y <= highY; y += 1) {
        const centreY = y + 0.5;
        for (let x = lowX; x <= highX; x += 1) {
          const centreX = x + 0.5;
          if (!overlapsUnitVoxel(
            ax - centreX, ay - centreY, az - centreZ,
            bx - centreX, by - centreY, bz - centreZ,
            cx - centreX, cy - centreY, cz - centreZ,
          )) continue;

          closestBarycentric(centreX, centreY, centreZ, ax, ay, az, bx, by, bz, cx, cy, cz, barycentric);
          let red = SRGB_TO_LINEAR[material.color[0]];
          let green = SRGB_TO_LINEAR[material.color[1]];
          let blue = SRGB_TO_LINEAR[material.color[2]];
          let alpha = material.opacity;

          if (material.texture && geometry.uvs) {
            const uvAt = triangle * 6;
            const u = geometry.uvs[uvAt] * barycentric[0] + geometry.uvs[uvAt + 2] * barycentric[1] + geometry.uvs[uvAt + 4] * barycentric[2];
            const v = geometry.uvs[uvAt + 1] * barycentric[0] + geometry.uvs[uvAt + 3] * barycentric[1] + geometry.uvs[uvAt + 5] * barycentric[2];
            sampleTexture(material.texture, u, v, texel);
            red *= texel[0];
            green *= texel[1];
            blue *= texel[2];
            if (material.textureAlpha !== false) alpha *= texel[3];
          }
          if (geometry.vertexColors) {
            const colorAt = triangle * 9;
            for (let channel = 0; channel < 3; channel += 1) {
              const blended = SRGB_TO_LINEAR[geometry.vertexColors[colorAt + channel]] * barycentric[0]
                + SRGB_TO_LINEAR[geometry.vertexColors[colorAt + 3 + channel]] * barycentric[1]
                + SRGB_TO_LINEAR[geometry.vertexColors[colorAt + 6 + channel]] * barycentric[2];
              if (channel === 0) red *= blended;
              else if (channel === 1) green *= blended;
              else blue *= blended;
            }
          }
          if (options.alphaThreshold >= 0 && alpha * 255 <= options.alphaThreshold) continue;
          visit(triangle, x + y * strideY + z * strideZ, red, green, blue);
        }
      }
    }
  }
  return degenerate;
}

/**
 * Rasterize a triangle mesh into a voxel field.
 *
 * Every voxel a triangle passes through is marked, and every marked voxel takes
 * the average of the surface colour over the samples that reached it. Voxels
 * outside `size` are dropped rather than clamped: the caller sized the grid
 * from the model's own bounds, so anything outside it is float slop at the top
 * face, not geometry.
 */
// 中文：光栅化网格为体素场；每个体素取命中样本的平均色。
export function voxelizeMesh(
  geometry: ModelGeometry,
  materials: readonly SurfaceMaterial[],
  size: VoxelGridSize,
  options: VoxelizeOptions,
): VoxelField {
  const count = size.x * size.y * size.z;
  if (!(count > 0)) throw new Error("体素网格尺寸必须为正。");
  const kind = new Uint8Array(count);
  const sums = new Float32Array(count * 3);
  const hits = new Uint32Array(count);
  const degenerate = forEachMeshVoxel(geometry, materials, size, options, (_triangle, index, red, green, blue) => {
    kind[index] = VOXEL_SURFACE;
    sums[index * 3] += red;
    sums[index * 3 + 1] += green;
    sums[index * 3 + 2] += blue;
    hits[index] += 1;
  });

  const colors = new Uint8Array(count * 3);
  let surface = 0;
  for (let index = 0; index < count; index += 1) {
    if (kind[index] === VOXEL_EMPTY) continue;
    surface += 1;
    const taps = hits[index] || 1;
    colors[index * 3] = linearToSrgbByte(sums[index * 3] / taps);
    colors[index * 3 + 1] = linearToSrgbByte(sums[index * 3 + 1] / taps);
    colors[index * 3 + 2] = linearToSrgbByte(sums[index * 3 + 2] / taps);
  }

  return { size, kind, colors, surface, interior: 0, degenerate };
}

/**
 * Attribute rasterized surface voxels to adaptive patches.
 *
 * `trianglePatches[n] >= 0` assigns triangle `n` to that patch; negative means
 * the triangle stays on the fallback path. The result is `-1` for no hit,
 * `-2` for a fallback/mixed seam, or the unique patch id which alone hit the
 * voxel. Only that last state is safe for an atomic plate-for-voxel swap.
 */
// 中文：把光栅化体素归属到自适应面片；仅唯一归属的体素可被斜板替换。
export function rasterizeTriangleOwners(
  geometry: ModelGeometry,
  materials: readonly SurfaceMaterial[],
  size: VoxelGridSize,
  options: VoxelizeOptions,
  trianglePatches: ArrayLike<number>,
  onPatchConflict?: (patch: number, index: number) => void,
): Int32Array {
  if (trianglePatches.length < geometry.triangleCount) {
    throw new Error("triangle patch array is smaller than the mesh");
  }
  const count = size.x * size.y * size.z;
  if (!(count > 0)) throw new Error("体素网格尺寸必须为正。");
  const owners = new Int32Array(count).fill(-1);
  forEachMeshVoxel(geometry, materials, size, options, (triangle, index) => {
    const patch = trianglePatches[triangle];
    const current = owners[index];
    if (patch < 0) {
      if (current >= 0) onPatchConflict?.(current, index);
      owners[index] = -2;
    } else if (current === -2) {
      onPatchConflict?.(patch, index);
    } else if (current >= 0 && current !== patch) {
      onPatchConflict?.(current, index);
      onPatchConflict?.(patch, index);
      owners[index] = -2;
    } else if (current === -1) {
      owners[index] = patch;
    }
  });
  return owners;
}

/* -------------------------------------------------------------------------- *
 * Voxels that arrived as voxels
 * -------------------------------------------------------------------------- */

/**
 * A model that was already a voxel grid -- a MagicaVoxel `.vox` file.
 *
 * Sparse rather than dense because the format allows 256 on a side, and a dense
 * grid of that would be sixty-seven million entries to hold a model that is
 * usually a few thousand.
 */
// 中文：稀疏体素模型（.vox）的存储形式。
export interface SparseVoxels {
  size: VoxelGridSize;
  /** Voxel coordinates, three per voxel. */
  cells: Uint16Array;
  /** sRGB bytes, three per voxel. */
  colors: Uint8Array;
  count: number;
}

function packCell(x: number, y: number, z: number, size: VoxelGridSize): number {
  return x + y * size.x + z * size.x * size.y;
}

/**
 * Resample a voxel model onto the target grid.
 *
 * One loop covers both directions. Each target voxel claims the box of source
 * voxels it covers: when the target is coarser that box holds several and their
 * colours are averaged, and when it is finer the box is smaller than a source
 * voxel and holds exactly the one containing it. A target voxel is filled if
 * *any* source voxel in its box was -- rounding a limb away because it was
 * outvoted is how a figure loses its fingers.
 *
 * At equal resolution the box is exactly one source voxel, so the model is
 * reproduced unchanged, which is the whole reason `.vox` is worth a path of its
 * own instead of being turned into triangles first.
 */
// 中文：把体素模型重采样到目标网格，支持放大与缩小两个方向。
export function resampleVoxels(voxels: SparseVoxels, size: VoxelGridSize): VoxelField {
  const count = size.x * size.y * size.z;
  if (!(count > 0)) throw new Error("体素网格尺寸必须为正。");
  const lookup = new Map<number, number>();
  for (let index = 0; index < voxels.count; index += 1) {
    lookup.set(packCell(voxels.cells[index * 3], voxels.cells[index * 3 + 1], voxels.cells[index * 3 + 2], voxels.size), index);
  }

  const kind = new Uint8Array(count);
  const colors = new Uint8Array(count * 3);
  const ratioX = voxels.size.x / size.x;
  const ratioY = voxels.size.y / size.y;
  const ratioZ = voxels.size.z / size.z;
  let surface = 0;

  /** The source range one target index covers, never empty. */
  const spanLow = (index: number, ratio: number): number => Math.max(0, Math.floor(index * ratio));
  const spanHigh = (index: number, ratio: number, extent: number): number =>
    Math.min(extent - 1, Math.max(spanLow(index, ratio), Math.ceil((index + 1) * ratio) - 1));

  for (let z = 0; z < size.z; z += 1) {
    const lowZ = spanLow(z, ratioZ);
    const highZ = spanHigh(z, ratioZ, voxels.size.z);
    for (let y = 0; y < size.y; y += 1) {
      const lowY = spanLow(y, ratioY);
      const highY = spanHigh(y, ratioY, voxels.size.y);
      for (let x = 0; x < size.x; x += 1) {
        const lowX = spanLow(x, ratioX);
        const highX = spanHigh(x, ratioX, voxels.size.x);
        let red = 0;
        let green = 0;
        let blue = 0;
        let taps = 0;
        for (let sz = lowZ; sz <= highZ; sz += 1) {
          for (let sy = lowY; sy <= highY; sy += 1) {
            for (let sx = lowX; sx <= highX; sx += 1) {
              const found = lookup.get(packCell(sx, sy, sz, voxels.size));
              if (found === undefined) continue;
              red += SRGB_TO_LINEAR[voxels.colors[found * 3]];
              green += SRGB_TO_LINEAR[voxels.colors[found * 3 + 1]];
              blue += SRGB_TO_LINEAR[voxels.colors[found * 3 + 2]];
              taps += 1;
            }
          }
        }
        if (taps === 0) continue;
        const index = x + y * size.x + z * size.x * size.y;
        kind[index] = VOXEL_SURFACE;
        colors[index * 3] = linearToSrgbByte(red / taps);
        colors[index * 3 + 1] = linearToSrgbByte(green / taps);
        colors[index * 3 + 2] = linearToSrgbByte(blue / taps);
        surface += 1;
      }
    }
  }

  return { size, kind, colors, surface, interior: 0, degenerate: 0 };
}

/* -------------------------------------------------------------------------- *
 * Filling what the surface encloses
 * -------------------------------------------------------------------------- */

/**
 * Mark everything the surface encloses as interior, and give it one colour.
 *
 * Found by flooding inwards from the grid's own boundary rather than by testing
 * each voxel: the surface is conservative, so any six-connected path from
 * outside to inside crosses a voxel the surface marked, and the flood cannot
 * leak. A model that is not closed leaks everywhere instead and simply stays
 * hollow, which is the right answer for a mesh with holes in it.
 *
 * The fill colour is flat on purpose. Interior voxels are invisible, and one
 * colour is one colour to merge: the inside of a solid figure collapses to a
 * handful of large blocks instead of thousands of small ones.
 */
// 中文：从网格边界向内洪泛，标记被表面包围的内部体素。
export function fillInterior(field: VoxelField, color: Rgb): VoxelField {
  const { size, kind, colors } = field;
  const count = size.x * size.y * size.z;
  const strideY = size.x;
  const strideZ = size.x * size.y;
  const outside = new Uint8Array(count);
  const stack = new Int32Array(count);
  let top = 0;

  const seed = (index: number): void => {
    if (kind[index] !== VOXEL_EMPTY || outside[index]) return;
    outside[index] = 1;
    stack[top] = index;
    top += 1;
  };

  for (let z = 0; z < size.z; z += 1) {
    for (let y = 0; y < size.y; y += 1) {
      for (let x = 0; x < size.x; x += 1) {
        if (x !== 0 && x !== size.x - 1 && y !== 0 && y !== size.y - 1 && z !== 0 && z !== size.z - 1) continue;
        seed(x + y * strideY + z * strideZ);
      }
    }
  }

  while (top > 0) {
    top -= 1;
    const index = stack[top];
    const x = index % size.x;
    const y = Math.floor(index / strideY) % size.y;
    const z = Math.floor(index / strideZ);
    if (x > 0) seed(index - 1);
    if (x < size.x - 1) seed(index + 1);
    if (y > 0) seed(index - strideY);
    if (y < size.y - 1) seed(index + strideY);
    if (z > 0) seed(index - strideZ);
    if (z < size.z - 1) seed(index + strideZ);
  }

  let interior = 0;
  for (let index = 0; index < count; index += 1) {
    if (kind[index] !== VOXEL_EMPTY || outside[index]) continue;
    kind[index] = VOXEL_INTERIOR;
    colors[index * 3] = color[0];
    colors[index * 3 + 1] = color[1];
    colors[index * 3 + 2] = color[2];
    interior += 1;
  }
  return { ...field, kind, colors, interior };
}

/** The average of every surface voxel's colour, in linear light. */
// 中文：表面体素连线颜色的平均值，用作内部填充色。
export function averageSurfaceColor(field: VoxelField): Rgb {
  const count = field.size.x * field.size.y * field.size.z;
  let red = 0;
  let green = 0;
  let blue = 0;
  let taps = 0;
  for (let index = 0; index < count; index += 1) {
    if (field.kind[index] !== VOXEL_SURFACE) continue;
    red += SRGB_TO_LINEAR[field.colors[index * 3]];
    green += SRGB_TO_LINEAR[field.colors[index * 3 + 1]];
    blue += SRGB_TO_LINEAR[field.colors[index * 3 + 2]];
    taps += 1;
  }
  if (taps === 0) return [255, 255, 255];
  return [linearToSrgbByte(red / taps), linearToSrgbByte(green / taps), linearToSrgbByte(blue / taps)];
}
