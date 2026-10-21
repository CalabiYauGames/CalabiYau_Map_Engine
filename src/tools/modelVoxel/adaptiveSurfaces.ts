/**
 * Voxel-owned mesh-to-plate fitting for the adaptive model generator.
 *
 * A fitted mesh surface is only a proposal. It becomes Item 7 after the full
 * voxel baseline proves which complete ordinary primitives it can replace,
 * without taking seams, corners, interior, or colour detail with it.
 */

// 中文：自适应塑形——把网格平面拟合成旋转斜板，仅替换完全归属的体素。

import {
  solveBest,
  unionReachableRange,
  type PaintCandidate,
  type Rgb,
  type ToneMapping,
} from "../imageMap/paintFormula";
import { PLATE_ITEM_ID, PLATE_THICKNESS } from "../imageMap/plate";
import { quantizeRgb } from "./modelOptions";
import {
  rasterizeTriangleOwners,
  VOXEL_SURFACE,
  type ModelGeometry,
  type SurfaceMaterial,
  type VoxelField,
} from "./voxelize";

type Vec3 = [number, number, number];

// 中文：自适应塑形选项：网格、体素场、候选物与颜色基线。
export interface AdaptiveSurfaceOptions {
  geometry: ModelGeometry;
  materials: readonly SurfaceMaterial[];
  /** Complete voxel result; adaptive shaping may only remove owned surface cells. */
  field: VoxelField;
  /** Physical X/Y/Z size of a voxel after model orientation. */
  cellSize: Vec3;
  origin: Vec3;
  span: Vec3;
  candidate: PaintCandidate;
  mapping: ToneMapping;
  alphaThreshold: number;
  flipWinding: boolean;
  /** Allow local smooth patches in addition to exact rectangles. */
  enhanced?: boolean;
  /** Ordinary-block merge setting; fitted features remain single stretched plates. */
  merge?: boolean;
  /** Maximum face-axis span in voxels; zero means unlimited. */
  maxSpan?: number;
  /** Colour levels per channel; zero disables quantization. */
  levels?: number;
  /** Maximum transformed plates to allocate; omitted means no local ceiling. */
  maxPieces?: number;
  /** The authoritative ordinary/full-size colour solution every proposal competes with. */
  baseline: AdaptiveVoxelBaseline;
}

// 中文：基线颜色标签及各自渲染颜色，供斜板方案对比。
export interface AdaptiveVoxelBaseline {
  /** Final ordinary colour label of every grid cell. */
  labels: Int32Array;
  /** Rendered colour for each label. */
  rendered: readonly Rgb[];
}

// 中文：塑形结果：斜板变换、染料、误差，以及被替换的体素位图。
export interface AdaptiveSurfacePlan {
  count: number;
  mins: Float32Array;
  sizes: Float32Array;
  positions: Float32Array;
  scales: Float32Array;
  rotations: Float32Array;
  itemIds: Uint16Array;
  dyes: Uint8Array;
  rendered: Uint8Array;
  compact: Uint8Array;
  clipped: number;
  errorSum: number;
  maxError: number;
  shades: number;
  /** Surface voxels atomically replaced by fitted plates. */
  colorSamples: number;
  /** Surface voxels replaced by this plate set, one bit per grid cell. */
  removedVoxels: Uint8Array;
  /** Number of accepted non-axis-aligned features. */
  shapedFeatures: number;
}

interface Triangle {
  sourceIndex: number;
  vertices: [Vec3, Vec3, Vec3];
  normal: Vec3;
  plane: number;
  area: number;
  material: number;
}

interface FittedPlate {
  centre: Vec3;
  normal: Vec3;
  u: Vec3;
  v: Vec3;
  width: number;
  height: number;
}

interface ApproximatePlate extends FittedPlate {
  quality: number;
}

const WHITE_MATERIAL: SurfaceMaterial = { color: [255, 255, 255], opacity: 1, texture: null };
const KEY_SCALE = 100_000;
const EPSILON = 1e-5;
const PLANE_EPSILON = 1e-4;
const MAX_SMOOTH_ANGLE = 32 * Math.PI / 180;
const MIN_SMOOTH_DOT = Math.cos(MAX_SMOOTH_ANGLE);
const MAX_PATCH_SPAN_CELLS = 4;
const MIN_PATCH_EDGE_CELLS = 0.2;
const MIN_PATCH_AREA_CELLS = 0.2;
const MAX_PATCH_WARP_CELLS = 0.1;
const MIN_SMOOTH_COVERAGE = 0.97;
const AXIS_ALIGNED_DOT = Math.cos(5 * Math.PI / 180);

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function subtract(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function scale(a: Vec3, amount: number): Vec3 {
  return [a[0] * amount, a[1] * amount, a[2] * amount];
}

function add(a: Vec3, b: Vec3): Vec3 {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function length(a: Vec3): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function normalize(value: Vec3): Vec3 | null {
  const magnitude = length(value);
  return magnitude > EPSILON ? scale(value, 1 / magnitude) : null;
}

function vertexKey(vertex: Vec3): string {
  return `${Math.round(vertex[0] * KEY_SCALE)},${Math.round(vertex[1] * KEY_SCALE)},${Math.round(vertex[2] * KEY_SCALE)}`;
}

function edgeKey(a: Vec3, b: Vec3): string {
  const first = vertexKey(a);
  const second = vertexKey(b);
  return first < second ? `${first}|${second}` : `${second}|${first}`;
}

function samePlane(a: Triangle, b: Triangle): boolean {
  return dot(a.normal, b.normal) >= 1 - EPSILON
    && Math.abs(a.plane - b.plane) <= PLANE_EPSILON
    && a.material === b.material;
}

function matrixToUnrealRotation(xAxis: Vec3, yAxis: Vec3, zAxis: Vec3): Vec3 {
  const radians = 180 / Math.PI;
  const pitch = Math.asin(Math.max(-1, Math.min(1, xAxis[2])));
  const cp = Math.cos(pitch);
  let yaw: number;
  let roll: number;
  if (Math.abs(cp) > 1e-7) {
    yaw = Math.atan2(xAxis[1], xAxis[0]);
    roll = Math.atan2(-yAxis[2], zAxis[2]);
  } else {
    yaw = Math.atan2(-yAxis[0], yAxis[1]);
    roll = 0;
  }
  const clean = (value: number): number => Math.abs(value) < 1e-7 ? 0 : value * radians;
  return [clean(pitch), clean(yaw), clean(roll)];
}

/** Return one complete rectangle for a component, or null if it is ambiguous. */
// 中文：把共面三角面片拟合为一个矩形板；失败时返回 null。
function fitRectangle(component: readonly Triangle[]): FittedPlate | null {
  const edges = new Map<string, { a: Vec3; b: Vec3; count: number }>();
  let area = 0;
  for (const triangle of component) {
    area += triangle.area;
    for (let edge = 0; edge < 3; edge += 1) {
      const a = triangle.vertices[edge];
      const b = triangle.vertices[(edge + 1) % 3];
      const key = edgeKey(a, b);
      const found = edges.get(key);
      if (found) found.count += 1;
      else edges.set(key, { a, b, count: 1 });
    }
  }
  if ([...edges.values()].some((edge) => edge.count > 2)) return null;
  const boundary = [...edges.values()].filter((edge) => edge.count === 1);
  if (boundary.length < 4) return null;
  let longest = boundary[0];
  for (const edge of boundary) {
    if (length(subtract(edge.b, edge.a)) > length(subtract(longest.b, longest.a))) longest = edge;
  }
  const direction = subtract(longest.b, longest.a);
  const directionLength = length(direction);
  if (!(directionLength > EPSILON)) return null;
  let u = scale(direction, 1 / directionLength);
  const dominant = Math.abs(u[0]) >= Math.abs(u[1]) && Math.abs(u[0]) >= Math.abs(u[2]) ? 0 : Math.abs(u[1]) >= Math.abs(u[2]) ? 1 : 2;
  if (u[dominant] < 0) u = scale(u, -1);
  const normal = component[0].normal;
  const v = cross(normal, u);

  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  for (const triangle of component) {
    for (const vertex of triangle.vertices) {
      const projectedU = dot(vertex, u);
      const projectedV = dot(vertex, v);
      minU = Math.min(minU, projectedU); maxU = Math.max(maxU, projectedU);
      minV = Math.min(minV, projectedV); maxV = Math.max(maxV, projectedV);
    }
  }
  const width = maxU - minU;
  const height = maxV - minV;
  if (!(width > EPSILON) || !(height > EPSILON)) return null;
  const tolerance = Math.max(PLANE_EPSILON, Math.max(width, height) * 1e-4);
  if (Math.abs(area - width * height) > Math.max(tolerance, width * height * 1e-4)) return null;

  let perimeter = 0;
  for (const edge of boundary) {
    const au = dot(edge.a, u), av = dot(edge.a, v);
    const bu = dot(edge.b, u), bv = dot(edge.b, v);
    const fixedU = Math.abs(au - bu) <= tolerance && (Math.abs(au - minU) <= tolerance || Math.abs(au - maxU) <= tolerance);
    const fixedV = Math.abs(av - bv) <= tolerance && (Math.abs(av - minV) <= tolerance || Math.abs(av - maxV) <= tolerance);
    if (!fixedU && !fixedV) return null;
    perimeter += length(subtract(edge.b, edge.a));
  }
  if (Math.abs(perimeter - 2 * (width + height)) > Math.max(tolerance * boundary.length, (width + height) * 1e-4)) return null;

  const centre = add(add(scale(u, (minU + maxU) / 2), scale(v, (minV + maxV) / 2)), scale(normal, component[0].plane));
  return { centre, normal, u, v, width, height };
}

function canonicalDirection(value: Vec3): Vec3 {
  const dominant = Math.abs(value[0]) >= Math.abs(value[1]) && Math.abs(value[0]) >= Math.abs(value[2])
    ? 0
    : Math.abs(value[1]) >= Math.abs(value[2]) ? 1 : 2;
  return value[dominant] < 0 ? scale(value, -1) : value;
}

/** Fit two smooth neighbour triangles to one bounded tangent rectangle. */
// 中文：把两个近似共面三角面片拟合成一块切向矩形（勉强拟合）。
function fitSmoothPair(first: Triangle, second: Triangle, cellUnit: number): ApproximatePlate | null {
  const normalDot = dot(first.normal, second.normal);
  if (first.material !== second.material || normalDot < MIN_SMOOTH_DOT) return null;
  const normal = normalize(add(scale(first.normal, first.area), scale(second.normal, second.area)));
  if (!normal) return null;

  const unique = new Map<string, Vec3>();
  const edges = new Map<string, { a: Vec3; b: Vec3; count: number }>();
  for (const triangle of [first, second]) {
    for (const vertex of triangle.vertices) unique.set(vertexKey(vertex), vertex);
    for (let edge = 0; edge < 3; edge += 1) {
      const a = triangle.vertices[edge];
      const b = triangle.vertices[(edge + 1) % 3];
      const key = edgeKey(a, b);
      const found = edges.get(key);
      if (found) found.count += 1;
      else edges.set(key, { a, b, count: 1 });
    }
  }
  if (unique.size !== 4) return null;
  const boundary = [...edges.values()].filter((edge) => edge.count === 1);
  if (boundary.length !== 4) return null;

  const vertices = [...unique.values()];
  const anchor = scale(vertices.reduce<Vec3>((sum, vertex) => add(sum, vertex), [0, 0, 0]), 1 / vertices.length);
  let best: ApproximatePlate | null = null;
  for (const edge of boundary) {
    const rawU = subtract(edge.b, edge.a);
    const projectedU = subtract(rawU, scale(normal, dot(rawU, normal)));
    const normalizedU = normalize(projectedU);
    if (!normalizedU) continue;
    const u = canonicalDirection(normalizedU);
    const v = normalize(cross(normal, u));
    if (!v) continue;

    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    let minNormal = Infinity, maxNormal = -Infinity;
    for (const vertex of vertices) {
      const relative = subtract(vertex, anchor);
      const alongU = dot(relative, u);
      const alongV = dot(relative, v);
      const alongNormal = dot(relative, normal);
      minU = Math.min(minU, alongU); maxU = Math.max(maxU, alongU);
      minV = Math.min(minV, alongV); maxV = Math.max(maxV, alongV);
      minNormal = Math.min(minNormal, alongNormal); maxNormal = Math.max(maxNormal, alongNormal);
    }
    const width = maxU - minU;
    const height = maxV - minV;
    const warp = maxNormal - minNormal;
    if (
      width < MIN_PATCH_EDGE_CELLS * cellUnit
      || height < MIN_PATCH_EDGE_CELLS * cellUnit
      || width > MAX_PATCH_SPAN_CELLS * cellUnit
      || height > MAX_PATCH_SPAN_CELLS * cellUnit
      || width * height < MIN_PATCH_AREA_CELLS * cellUnit * cellUnit
      || warp > MAX_PATCH_WARP_CELLS * cellUnit
    ) continue;

    let projectedArea = 0;
    for (const triangle of [first, second]) {
      const raw = cross(subtract(triangle.vertices[1], triangle.vertices[0]), subtract(triangle.vertices[2], triangle.vertices[0]));
      projectedArea += Math.abs(dot(raw, normal)) / 2;
    }
    const coverage = Math.min(1, projectedArea / (width * height));
    if (coverage < MIN_SMOOTH_COVERAGE) continue;
    // Item 7 occupies local X [-thickness, 0]. Put its visible X=0 face on
    // the patch's outermost point so every source vertex lies inside the
    // one-sided thickness rather than leaving half the curved patch exposed.
    const centre = add(
      add(add(anchor, scale(u, (minU + maxU) / 2)), scale(v, (minV + maxV) / 2)),
      scale(normal, maxNormal),
    );
    const quality = coverage * 0.7 + normalDot * 0.25 - (warp / cellUnit) * 0.05;
    if (!best || quality > best.quality) best = { centre, normal, u, v, width, height, quality };
  }
  return best;
}

function plateSafeForMaterial(
  options: AdaptiveSurfaceOptions,
  material: SurfaceMaterial,
): boolean {
  // Alpha-tested textures can contain geometric holes which a rectangle must
  // not bridge. Opaque RGB and vertex colours are instead judged against the
  // already-sampled voxel colours below.
  return !(
    material.texture
    && options.geometry.uvs
    && material.textureAlpha !== false
    && options.alphaThreshold >= 0
  );
}

interface PlateSubdivision {
  piecesU: number;
  piecesV: number;
  count: number;
  width: number;
  height: number;
}

function plateSubdivision(plate: FittedPlate, options: AdaptiveSurfaceOptions, detailUnit: number): PlateSubdivision {
  const requested = Math.floor(options.maxSpan ?? 0);
  const physicalLimit = requested > 0 ? requested * detailUnit : 0;
  const piecesU = physicalLimit > 0 ? Math.max(1, Math.ceil(plate.width / physicalLimit - EPSILON)) : 1;
  const piecesV = physicalLimit > 0 ? Math.max(1, Math.ceil(plate.height / physicalLimit - EPSILON)) : 1;
  return {
    piecesU,
    piecesV,
    count: piecesU * piecesV,
    width: plate.width / piecesU,
    height: plate.height / piecesV,
  };
}

function transformedPlateBounds(
  plate: FittedPlate,
  origin: Vec3,
  thickness: number,
): { centre: Vec3; low: Vec3; high: Vec3 } {
  const centre: Vec3 = [
    origin[0] + plate.centre[0],
    origin[1] + plate.centre[1],
    origin[2] + plate.centre[2],
  ];
  const width = plate.width;
  const height = plate.height;
  const low: Vec3 = [Infinity, Infinity, Infinity];
  const high: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const face of [0, 1]) {
    for (const sideU of [-1, 1]) {
      for (const sideV of [-1, 1]) {
        const point = add(
          add(add(centre, scale(plate.u, sideU * width / 2)), scale(plate.v, sideV * height / 2)),
          scale(plate.normal, -face * thickness),
        );
        for (let axis = 0; axis < 3; axis += 1) {
          low[axis] = Math.min(low[axis], point[axis]);
          high[axis] = Math.max(high[axis], point[axis]);
        }
      }
    }
  }
  return { centre, low, high };
}

interface PlateProposal {
  fitted: FittedPlate;
  triangles: Triangle[];
}

interface AcceptedPlate extends PlateProposal {
  claims: number[];
  subdivision: PlateSubdivision;
  dye: Rgb;
  shown: Rgb;
  clipped: boolean;
  errorSum: number;
  maxError: number;
  actorSaving: number;
  oblique: boolean;
}

function cellCentre(index: number, field: VoxelField, cellSize: Vec3): Vec3 {
  const strideZ = field.size.x * field.size.y;
  const z = Math.floor(index / strideZ);
  const y = Math.floor(index / field.size.x) % field.size.y;
  const x = index % field.size.x;
  return [(x + 0.5) * cellSize[0], (y + 0.5) * cellSize[1], (z + 0.5) * cellSize[2]];
}

function projectedCellRadius(axis: Vec3, cellSize: Vec3): number {
  return 0.5 * (
    Math.abs(axis[0]) * cellSize[0]
    + Math.abs(axis[1]) * cellSize[1]
    + Math.abs(axis[2]) * cellSize[2]
  );
}

/** Crop a source rectangle to the surface voxels it actually owns. */
function cropPlateToClaims(plate: FittedPlate, claims: readonly number[], field: VoxelField, cellSize: Vec3): FittedPlate | null {
  const radiusU = projectedCellRadius(plate.u, cellSize);
  const radiusV = projectedCellRadius(plate.v, cellSize);
  let lowU = Infinity, highU = -Infinity, lowV = Infinity, highV = -Infinity;
  for (const index of claims) {
    const relative = subtract(cellCentre(index, field, cellSize), plate.centre);
    const alongU = dot(relative, plate.u);
    const alongV = dot(relative, plate.v);
    lowU = Math.min(lowU, alongU - radiusU);
    highU = Math.max(highU, alongU + radiusU);
    lowV = Math.min(lowV, alongV - radiusV);
    highV = Math.max(highV, alongV + radiusV);
  }
  lowU = Math.max(-plate.width / 2, lowU);
  highU = Math.min(plate.width / 2, highU);
  lowV = Math.max(-plate.height / 2, lowV);
  highV = Math.min(plate.height / 2, highV);
  if (highU - lowU <= EPSILON || highV - lowV <= EPSILON) return null;
  return {
    ...plate,
    centre: add(add(plate.centre, scale(plate.u, (lowU + highU) / 2)), scale(plate.v, (lowV + highV) / 2)),
    width: highU - lowU,
    height: highV - lowV,
  };
}

type Vec2 = [number, number];

function platePoint2(plate: FittedPlate, point: Vec3): Vec2 {
  const relative = subtract(point, plate.centre);
  return [dot(relative, plate.u), dot(relative, plate.v)];
}

function pointInTriangle2(point: Vec2, triangle: [Vec2, Vec2, Vec2]): boolean {
  const side = (a: Vec2, b: Vec2): number => (b[0] - a[0]) * (point[1] - a[1])
    - (b[1] - a[1]) * (point[0] - a[0]);
  const first = side(triangle[0], triangle[1]);
  const second = side(triangle[1], triangle[2]);
  const third = side(triangle[2], triangle[0]);
  return (first >= -PLANE_EPSILON && second >= -PLANE_EPSILON && third >= -PLANE_EPSILON)
    || (first <= PLANE_EPSILON && second <= PLANE_EPSILON && third <= PLANE_EPSILON);
}

function segmentIntersectsRectangle(from: Vec2, to: Vec2, halfWidth: number, halfHeight: number): boolean {
  let low = 0, high = 1;
  const delta: Vec2 = [to[0] - from[0], to[1] - from[1]];
  for (const [start, step, extent] of [[from[0], delta[0], halfWidth], [from[1], delta[1], halfHeight]] as const) {
    if (Math.abs(step) <= EPSILON) {
      if (Math.abs(start) > extent) return false;
      continue;
    }
    const first = (-extent - start) / step;
    const second = (extent - start) / step;
    low = Math.max(low, Math.min(first, second));
    high = Math.min(high, Math.max(first, second));
    if (low > high) return false;
  }
  return true;
}

function coplanarTriangleOverlapsPlate(plate: FittedPlate, triangle: Triangle): boolean {
  const halfWidth = plate.width / 2 - PLANE_EPSILON;
  const halfHeight = plate.height / 2 - PLANE_EPSILON;
  if (!(halfWidth > 0 && halfHeight > 0)) return true;
  const projected = triangle.vertices.map((point) => platePoint2(plate, point)) as [Vec2, Vec2, Vec2];
  if (projected.some((point) => Math.abs(point[0]) <= halfWidth && Math.abs(point[1]) <= halfHeight)) return true;
  const corners: Vec2[] = [
    [-halfWidth, -halfHeight], [halfWidth, -halfHeight],
    [halfWidth, halfHeight], [-halfWidth, halfHeight],
  ];
  if (corners.some((corner) => pointInTriangle2(corner, projected))) return true;
  for (let edge = 0; edge < 3; edge += 1) {
    if (segmentIntersectsRectangle(projected[edge], projected[(edge + 1) % 3], halfWidth, halfHeight)) return true;
  }
  return false;
}

/** Reject detail that crosses the face interior, while allowing a shared outer edge. */
function triangleCrossesPlateInterior(plate: FittedPlate, triangle: Triangle): boolean {
  const plane = dot(plate.normal, plate.centre);
  const distances = triangle.vertices.map((point) => dot(plate.normal, point) - plane);
  if (distances.every((distance) => Math.abs(distance) <= PLANE_EPSILON)) {
    return coplanarTriangleOverlapsPlate(plate, triangle);
  }
  if (distances.every((distance) => distance > PLANE_EPSILON)
    || distances.every((distance) => distance < -PLANE_EPSILON)) return false;

  const intersections: Vec2[] = [];
  const addIntersection = (point: Vec3): void => {
    const projected = platePoint2(plate, point);
    if (!intersections.some((found) => Math.hypot(found[0] - projected[0], found[1] - projected[1]) <= PLANE_EPSILON)) {
      intersections.push(projected);
    }
  };
  for (let edge = 0; edge < 3; edge += 1) {
    const next = (edge + 1) % 3;
    const from = triangle.vertices[edge], to = triangle.vertices[next];
    const fromDistance = distances[edge], toDistance = distances[next];
    if (Math.abs(fromDistance) <= PLANE_EPSILON) addIntersection(from);
    if ((fromDistance < -PLANE_EPSILON && toDistance > PLANE_EPSILON)
      || (fromDistance > PLANE_EPSILON && toDistance < -PLANE_EPSILON)) {
      const amount = fromDistance / (fromDistance - toDistance);
      addIntersection(add(from, scale(subtract(to, from), amount)));
    }
  }
  const halfWidth = plate.width / 2 - PLANE_EPSILON;
  const halfHeight = plate.height / 2 - PLANE_EPSILON;
  if (!(halfWidth > 0 && halfHeight > 0)) return true;
  if (intersections.some((point) => Math.abs(point[0]) <= halfWidth && Math.abs(point[1]) <= halfHeight)) return true;
  return intersections.length >= 2
    && segmentIntersectsRectangle(intersections[0], intersections[1], halfWidth, halfHeight);
}

/** Aim Item 7's one-sided thickness towards the voxels, independent of winding. */
function aimThicknessInward(plate: FittedPlate, claims: readonly number[], field: VoxelField, cellSize: Vec3): FittedPlate {
  let side = 0;
  for (const index of claims) side += dot(subtract(cellCentre(index, field, cellSize), plate.centre), plate.normal);
  if (side <= 0) return plate;
  return { ...plate, normal: scale(plate.normal, -1), v: scale(plate.v, -1) };
}

/**
 * Propose transformed Item 7 surfaces, then replace only uniquely-owned
 * surface voxels. Axis-aligned plates need an actor saving; oblique plates may
 * spend actors because they remove stair steps.
 */
// 中文：审核所有斜板提案，只替换独占的体素；必要时拆分或舍弃。
export function fitAdaptiveSurfaces(options: AdaptiveSurfaceOptions): AdaptiveSurfacePlan | null {
  if (options.candidate.itemId !== PLATE_ITEM_ID) return null;
  if (options.cellSize.some((value) => !Number.isFinite(value) || value <= 0)) return null;
  if (options.baseline.labels.length < options.field.kind.length) {
    throw new Error("adaptive baseline labels are smaller than the voxel grid");
  }
  const detailUnit = Math.min(...options.cellSize);
  const triangles: Triangle[] = [];
  const edgeOwners = new Map<string, number[]>();
  const winding = options.flipWinding ? -1 : 1;

  for (let triangle = 0; triangle < options.geometry.triangleCount; triangle += 1) {
    const materialIndex = options.geometry.materials ? options.geometry.materials[triangle] : 0;
    const material = options.materials[materialIndex] ?? WHITE_MATERIAL;
    if (options.alphaThreshold >= 0 && material.opacity * 255 <= options.alphaThreshold) continue;
    const at = triangle * 9;
    const point = (offset: number): Vec3 => [
      options.geometry.positions[at + offset] * options.cellSize[0],
      options.geometry.positions[at + offset + 1] * options.cellSize[1],
      options.geometry.positions[at + offset + 2] * options.cellSize[2],
    ];
    const a = point(0), b = point(3), c = point(6);
    const raw = cross(subtract(b, a), subtract(c, a));
    const magnitude = length(raw);
    if (!(magnitude > 0)) continue;
    const normal = scale(raw, winding / magnitude);
    const index = triangles.length;
    triangles.push({ sourceIndex: triangle, vertices: [a, b, c], normal, plane: dot(normal, a), area: magnitude / 2, material: materialIndex });
    for (const [from, to] of [[a, b], [b, c], [c, a]] as const) {
      const key = edgeKey(from, to);
      const found = edgeOwners.get(key);
      if (found) found.push(index);
      else edgeOwners.set(key, [index]);
    }
  }
  if (triangles.length === 0) return null;

  const parent = Int32Array.from({ length: triangles.length }, (_, index) => index);
  const find = (value: number): number => {
    let root = value;
    while (parent[root] !== root) root = parent[root];
    while (parent[value] !== value) { const next = parent[value]; parent[value] = root; value = next; }
    return root;
  };
  const join = (a: number, b: number): void => {
    const rootA = find(a), rootB = find(b);
    if (rootA !== rootB) parent[rootB] = rootA;
  };
  for (const owners of edgeOwners.values()) {
    for (let at = 1; at < owners.length; at += 1) {
      if (samePlane(triangles[owners[0]], triangles[owners[at]])) join(owners[0], owners[at]);
    }
  }
  const components = new Map<number, Triangle[]>();
  for (let index = 0; index < triangles.length; index += 1) {
    const root = find(index);
    const component = components.get(root);
    if (component) component.push(triangles[index]);
    else components.set(root, [triangles[index]]);
  }

  const proposals: PlateProposal[] = [];
  const rejected = new Set<number>();
  for (const component of components.values()) {
    const material = options.materials[component[0].material] ?? WHITE_MATERIAL;
    const rectangle = fitRectangle(component);
    if (rectangle && plateSafeForMaterial(options, material)) proposals.push({ fitted: rectangle, triangles: component });
    else for (const triangle of component) rejected.add(triangle.sourceIndex);
  }

  if (options.enhanced && rejected.size > 1) {
    const sharp = new Set<number>();
    for (const owners of edgeOwners.values()) {
      for (let left = 0; left < owners.length; left += 1) {
        for (let right = left + 1; right < owners.length; right += 1) {
          const first = triangles[owners[left]];
          const second = triangles[owners[right]];
          if (first.material === second.material && dot(first.normal, second.normal) < MIN_SMOOTH_DOT) {
            sharp.add(first.sourceIndex);
            sharp.add(second.sourceIndex);
          }
        }
      }
    }
    const smooth: { first: Triangle; second: Triangle; fitted: ApproximatePlate }[] = [];
    for (const owners of edgeOwners.values()) {
      if (owners.length !== 2) continue;
      const first = triangles[owners[0]], second = triangles[owners[1]];
      const material = options.materials[first.material] ?? WHITE_MATERIAL;
      if (
        !rejected.has(first.sourceIndex) || !rejected.has(second.sourceIndex)
        || sharp.has(first.sourceIndex) || sharp.has(second.sourceIndex)
        || !plateSafeForMaterial(options, material)
      ) continue;
      const fitted = fitSmoothPair(first, second, detailUnit);
      if (fitted) smooth.push({ first, second, fitted });
    }
    smooth.sort((a, b) => b.fitted.quality - a.fitted.quality
      || a.first.sourceIndex - b.first.sourceIndex || a.second.sourceIndex - b.second.sourceIndex);
    for (const candidate of smooth) {
      if (!rejected.has(candidate.first.sourceIndex) || !rejected.has(candidate.second.sourceIndex)) continue;
      rejected.delete(candidate.first.sourceIndex);
      rejected.delete(candidate.second.sourceIndex);
      proposals.push({ fitted: candidate.fitted, triangles: [candidate.first, candidate.second] });
    }
  }
  if (proposals.length === 0) return null;

  const trianglePatches = new Int32Array(options.geometry.triangleCount).fill(-1);
  for (let patch = 0; patch < proposals.length; patch += 1) {
    for (const triangle of proposals[patch].triangles) trianglePatches[triangle.sourceIndex] = patch;
  }
  const mixedPatches = new Uint8Array(proposals.length);
  const owners = rasterizeTriangleOwners(
    options.geometry,
    options.materials,
    options.field.size,
    { alphaThreshold: options.alphaThreshold, flipWinding: options.flipWinding },
    trianglePatches,
    (patch) => { mixedPatches[patch] = 1; },
  );
  const claims: number[][] = Array.from({ length: proposals.length }, () => []);
  for (let index = 0; index < owners.length; index += 1) {
    const patch = owners[index];
    if (patch >= 0 && options.field.kind[index] === VOXEL_SURFACE) claims[patch].push(index);
  }

  const range = unionReachableRange([options.candidate]);
  const levels = options.levels ?? 0;
  // Both alternatives are already compared after their own colour solve, so
  // coarse source quantization must not grant Item 7 permission to erase a
  // materially better ordinary-block colour.
  const colourTolerance = 4;
  const accepted: AcceptedPlate[] = [];
  for (let patch = 0; patch < proposals.length; patch += 1) {
    const owned = claims[patch];
    if (owned.length === 0) continue;

    const cropped = cropPlateToClaims(proposals[patch].fitted, owned, options.field, options.cellSize);
    if (!cropped) continue;
    if (mixedPatches[patch]) {
      const ownTriangles = new Set(proposals[patch].triangles.map((triangle) => triangle.sourceIndex));
      if (triangles.some((triangle) => !ownTriangles.has(triangle.sourceIndex)
        && triangleCrossesPlateInterior(cropped, triangle))) continue;
    }
    const fitted = aimThicknessInward(cropped, owned, options.field, options.cellSize);
    const subdivision = plateSubdivision(fitted, options, detailUnit);
    const oblique = Math.max(...fitted.normal.map(Math.abs)) < AXIS_ALIGNED_DOT;
    const actorSaving = owned.length - subdivision.count;
    if (!oblique && actorSaving <= 0) continue;

    const sum: Rgb = [0, 0, 0];
    for (const index of owned) {
      sum[0] += options.field.colors[index * 3];
      sum[1] += options.field.colors[index * 3 + 1];
      sum[2] += options.field.colors[index * 3 + 2];
    }
    const average: Rgb = sum.map((value) => Math.round(value / owned.length)) as Rgb;
    const solved = solveBest([options.candidate], quantizeRgb(average, levels), options.mapping, range);
    let ordinaryError = 0, plateError = 0, candidateMaxError = 0;
    let validBaseline = true;
    for (const index of owned) {
      const label = options.baseline.labels[index];
      const ordinary = label >= 0 ? options.baseline.rendered[label] : undefined;
      if (!ordinary) { validBaseline = false; break; }
      let ordinaryVoxelError = 0;
      let plateVoxelError = 0;
      for (let channel = 0; channel < 3; channel += 1) {
        const source = options.field.colors[index * 3 + channel];
        const baselineError = Math.abs(ordinary[channel] - source);
        ordinaryError += baselineError;
        ordinaryVoxelError += baselineError;
        const error = Math.abs(solved.rendered[channel] - source);
        plateError += error;
        plateVoxelError += error;
        candidateMaxError = Math.max(candidateMaxError, error);
      }
      if (plateVoxelError / 3 > ordinaryVoxelError / 3 + colourTolerance) {
        validBaseline = false;
        break;
      }
    }
    if (!validBaseline || plateError / (owned.length * 3) > ordinaryError / (owned.length * 3) + colourTolerance) continue;

    const whole = transformedPlateBounds(fitted, options.origin, detailUnit);
    const inBounds = [0, 1, 2].every((axis) => whole.low[axis] >= options.origin[axis] - PLANE_EPSILON
      && whole.high[axis] <= options.origin[axis] + options.span[axis] + PLANE_EPSILON);
    if (!inBounds) continue;
    accepted.push({
      ...proposals[patch], fitted, claims: owned, subdivision,
      dye: [...solved.input] as Rgb,
      shown: solved.rendered.map(Math.round) as Rgb,
      clipped: solved.clipped,
      errorSum: plateError,
      maxError: candidateMaxError,
      actorSaving,
      oblique,
    });
  }
  if (accepted.length === 0) return null;
  accepted.sort((a, b) => b.actorSaving - a.actorSaving
    || Number(b.oblique) - Number(a.oblique)
    || a.triangles[0].sourceIndex - b.triangles[0].sourceIndex);

  const maximumPieces = options.maxPieces === undefined
    ? Number.POSITIVE_INFINITY
    : Number.isFinite(options.maxPieces) ? Math.max(0, Math.floor(options.maxPieces)) : 0;
  const removedVoxels = new Uint8Array(options.field.kind.length);
  const selected: AcceptedPlate[] = [];
  let emittedPieces = 0;
  for (const entry of accepted) {
    if (emittedPieces + entry.subdivision.count > maximumPieces) continue;
    if (entry.claims.some((index) => removedVoxels[index])) continue;
    for (const index of entry.claims) removedVoxels[index] = 1;
    emittedPieces += entry.subdivision.count;
    selected.push(entry);
  }
  if (selected.length === 0) return null;

  const mins: number[] = [], sizes: number[] = [], positions: number[] = [], scales: number[] = [], rotations: number[] = [];
  const dyes: number[] = [], rendered: number[] = [];
  const shadeKeys = new Set<number>();
  let clipped = 0, errorSum = 0, maxError = 0, colorSamples = 0, shapedFeatures = 0;
  for (const entry of selected) {
    const subdivision = entry.subdivision;
    for (let y = 0; y < subdivision.piecesV; y += 1) {
      for (let x = 0; x < subdivision.piecesU; x += 1) {
        const offsetU = (x + 0.5 - subdivision.piecesU / 2) * subdivision.width;
        const offsetV = (y + 0.5 - subdivision.piecesV / 2) * subdivision.height;
        const rectangle: FittedPlate = {
          ...entry.fitted,
          centre: add(add(entry.fitted.centre, scale(entry.fitted.u, offsetU)), scale(entry.fitted.v, offsetV)),
          width: subdivision.width,
          height: subdivision.height,
        };
        const piece = transformedPlateBounds(rectangle, options.origin, detailUnit);
        for (let axis = 0; axis < 3; axis += 1) {
          mins.push(piece.low[axis]);
          sizes.push(piece.high[axis] - piece.low[axis]);
          positions.push(piece.centre[axis]);
        }
        scales.push(detailUnit / PLATE_THICKNESS, subdivision.width, subdivision.height);
        rotations.push(...matrixToUnrealRotation(rectangle.normal, rectangle.u, rectangle.v));
        dyes.push(...entry.dye);
        rendered.push(...entry.shown);
      }
    }
    shadeKeys.add((entry.dye[0] << 16) | (entry.dye[1] << 8) | entry.dye[2]);
    if (entry.clipped) clipped += entry.claims.length;
    errorSum += entry.errorSum;
    maxError = Math.max(maxError, entry.maxError);
    colorSamples += entry.claims.length;
    if (entry.oblique) shapedFeatures += 1;
  }
  const count = positions.length / 3;
  return {
    count,
    mins: Float32Array.from(mins), sizes: Float32Array.from(sizes), positions: Float32Array.from(positions),
    scales: Float32Array.from(scales), rotations: Float32Array.from(rotations),
    itemIds: new Uint16Array(count).fill(PLATE_ITEM_ID), dyes: Uint8Array.from(dyes), rendered: Uint8Array.from(rendered),
    compact: new Uint8Array(count), clipped, errorSum, maxError, shades: shadeKeys.size, colorSamples,
    removedVoxels, shapedFeatures,
  };
}
