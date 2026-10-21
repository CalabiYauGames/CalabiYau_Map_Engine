// 中文：体素资格判定：只有标准单位立方体与普通不透明材质可入体素页。
import type { BufferGeometry } from "three";
import type { AssetLookup, AssetPart } from "../../api/loadAssetMap";
import type { ItemLookup } from "../../api/loadItemCatalog";
import type { MeshLibrary } from "../../api/loadMeshLibrary";

export const UNIT_VOXEL_GEOMETRY_TOLERANCE = 1e-4;
/** One half-float ULP below one, plus room for the bake's float arithmetic. */
export const UNIT_VOXEL_UV_TOLERANCE = (1 / 2048) + 1e-6;

const EXPECTED_MIN = [-0.5, 0, -0.5] as const;
const EXPECTED_MAX = [0.5, 1, 0.5] as const;

interface FaceProof {
  triangles: number;
  corners: number;
  doubleArea: number;
}

type VoxelFace = 0 | 1 | 2 | 3 | 4 | 5;

function near(left: number, right: number, tolerance: number): boolean {
  return Math.abs(left - right) <= tolerance;
}

function boundSide(value: number, axis: number, tolerance: number): 0 | 1 | null {
  if (near(value, EXPECTED_MIN[axis], tolerance)) return 0;
  if (near(value, EXPECTED_MAX[axis], tolerance)) return 1;
  return null;
}

/**
 * Prove that a geometry is the complete bottom-pivot unit cube used by mode 1.
 * Bounds alone are insufficient: a slope can share all six extrema.
 */
// 中文：从几何上证明其为轴对齐的完整单位立方体（底面枢轴）。
export function isAxisAlignedUnitVoxelGeometry(
  geometry: BufferGeometry,
  tolerance = UNIT_VOXEL_GEOMETRY_TOLERANCE,
): boolean {
  if (!Number.isFinite(tolerance) || tolerance <= 0) return false;
  const position = geometry.getAttribute("position");
  if (!position || position.itemSize < 3 || position.count < 8) return false;
  const index = geometry.getIndex();
  const elementCount = index?.count ?? position.count;
  if (elementCount !== 36 || elementCount % 3 !== 0) return false;
  if (geometry.drawRange.start !== 0) return false;
  if (Number.isFinite(geometry.drawRange.count) && geometry.drawRange.count !== elementCount) return false;

  const boundsMin = [Infinity, Infinity, Infinity];
  const boundsMax = [-Infinity, -Infinity, -Infinity];
  for (let vertex = 0; vertex < position.count; vertex += 1) {
    const values = [position.getX(vertex), position.getY(vertex), position.getZ(vertex)];
    if (!values.every(Number.isFinite)) return false;
    for (let axis = 0; axis < 3; axis += 1) {
      boundsMin[axis] = Math.min(boundsMin[axis], values[axis]);
      boundsMax[axis] = Math.max(boundsMax[axis], values[axis]);
      if (boundSide(values[axis], axis, tolerance) === null) return false;
    }
  }
  for (let axis = 0; axis < 3; axis += 1) {
    if (!near(boundsMin[axis], EXPECTED_MIN[axis], tolerance)) return false;
    if (!near(boundsMax[axis], EXPECTED_MAX[axis], tolerance)) return false;
  }

  const faces: FaceProof[] = Array.from(
    { length: 6 },
    (): FaceProof => ({ triangles: 0, corners: 0, doubleArea: 0 }),
  );
  const vertexAt = (element: number): [number, number, number] => {
    const vertex = index ? index.getX(element) : element;
    return [position.getX(vertex), position.getY(vertex), position.getZ(vertex)];
  };

  for (let element = 0; element < elementCount; element += 3) {
    const a = vertexAt(element);
    const b = vertexAt(element + 1);
    const c = vertexAt(element + 2);
    const ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const ac = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const cross = [
      ab[1] * ac[2] - ab[2] * ac[1],
      ab[2] * ac[0] - ab[0] * ac[2],
      ab[0] * ac[1] - ab[1] * ac[0],
    ];
    const dominantAxes = cross
      .map((value, axis) => ({ axis, magnitude: Math.abs(value) }))
      .filter(({ magnitude }) => magnitude > tolerance * 8);
    if (dominantAxes.length !== 1) return false;
    const axis = dominantAxes[0].axis;
    if (!near(Math.abs(cross[axis]), 1, tolerance * 16)) return false;

    const side = boundSide(a[axis], axis, tolerance);
    if (side === null
      || boundSide(b[axis], axis, tolerance) !== side
      || boundSide(c[axis], axis, tolerance) !== side) return false;
    const outwardSign = side === 0 ? -1 : 1;
    if (Math.sign(cross[axis]) !== outwardSign) return false;

    const projectedAxes = [0, 1, 2].filter((candidate) => candidate !== axis);
    let cornerMask = 0;
    for (const vertex of [a, b, c]) {
      const first = boundSide(vertex[projectedAxes[0]], projectedAxes[0], tolerance);
      const second = boundSide(vertex[projectedAxes[1]], projectedAxes[1], tolerance);
      if (first === null || second === null) return false;
      cornerMask |= 1 << (first | (second << 1));
    }
    const face = faces[axis * 2 + side];
    face.triangles += 1;
    face.corners |= cornerMask;
    face.doubleArea += Math.abs(cross[axis]);
  }

  return faces.every((face) => face.triangles === 2
    && face.corners === 0b1111
    && near(face.doubleArea, 2, tolerance * 32));
}

/**
 * Item 1's authored UV basis, indexed as -X, +X, -Y, +Y, -Z and +Z.
 *
 * Greedy faces must use this exact orientation. Accepting an arbitrary rotation
 * or mirror of the unit square changes directional diffuse and normal maps.
 */
export const CANONICAL_VOXEL_UV_BASIS = [
  { u: "+Z", v: "-Y" },
  { u: "-Z", v: "-Y" },
  { u: "-X", v: "+Z" },
  { u: "-X", v: "-Z" },
  { u: "-X", v: "-Y" },
  { u: "+X", v: "-Y" },
] as const;

function canonicalUv(face: VoxelFace, position: readonly [number, number, number]): [number, number] {
  const [x, y, z] = position;
  switch (face) {
    case 0: return [z + 0.5, 1 - y];
    case 1: return [0.5 - z, 1 - y];
    case 2: return [0.5 - x, z + 0.5];
    case 3: return [0.5 - x, 0.5 - z];
    case 4: return [0.5 - x, 1 - y];
    case 5: return [x + 0.5, 1 - y];
  }
}

/**
 * Prove that UVs and normals match the exact surface basis emitted for Item 1.
 * Shape proof is separate so callers cannot mistake valid bounds for a valid
 * textured voxel surface.
 */
// 中文：验证 UV 与法线符合标准体素表面朝向。
export function hasCanonicalVoxelSurfaceMapping(
  geometry: BufferGeometry,
  geometryTolerance = UNIT_VOXEL_GEOMETRY_TOLERANCE,
  uvTolerance = UNIT_VOXEL_UV_TOLERANCE,
): boolean {
  if (!isAxisAlignedUnitVoxelGeometry(geometry, geometryTolerance)
    || !Number.isFinite(uvTolerance)
    || uvTolerance <= 0
    || geometry.hasAttribute("tangent")) return false;
  const position = geometry.getAttribute("position");
  const uv = geometry.getAttribute("uv");
  const normal = geometry.getAttribute("normal");
  if (!uv || uv.itemSize < 2 || uv.count !== position.count
    || !normal || normal.itemSize < 3 || normal.count !== position.count) return false;
  const index = geometry.getIndex();
  const elementCount = index?.count ?? position.count;

  for (let element = 0; element < elementCount; element += 3) {
    const vertices = [0, 1, 2].map((corner) => index ? index.getX(element + corner) : element + corner);
    const points = vertices.map((vertex): [number, number, number] => [
      position.getX(vertex),
      position.getY(vertex),
      position.getZ(vertex),
    ]);
    let face: VoxelFace | null = null;
    for (let axis = 0; axis < 3; axis += 1) {
      const side = boundSide(points[0][axis], axis, geometryTolerance);
      if (side !== null && points.every((point) => boundSide(point[axis], axis, geometryTolerance) === side)) {
        face = (axis * 2 + side) as VoxelFace;
        break;
      }
    }
    if (face === null) return false;
    const normalAxis = Math.floor(face / 2);
    const normalSign = (face & 1) === 0 ? -1 : 1;
    for (let corner = 0; corner < 3; corner += 1) {
      const vertex = vertices[corner];
      const expectedUv = canonicalUv(face, points[corner]);
      const actualUv = [uv.getX(vertex), uv.getY(vertex)];
      const actualNormal = [normal.getX(vertex), normal.getY(vertex), normal.getZ(vertex)];
      if (!actualUv.every(Number.isFinite)
        || !near(actualUv[0], expectedUv[0], uvTolerance)
        || !near(actualUv[1], expectedUv[1], uvTolerance)
        || !actualNormal.every(Number.isFinite)) return false;
      for (let axis = 0; axis < 3; axis += 1) {
        const expected = axis === normalAxis ? normalSign : 0;
        if (!near(actualNormal[axis], expected, geometryTolerance)) return false;
      }
    }
  }
  return true;
}

/** Only ordinary, single-pass opaque cube materials can share voxel pages. */
// 中文：只有单面、不透明、无动画的普通立方体材质可用体素化。
export function isVoxelEligiblePart(part: AssetPart): boolean {
  return part.blocksPlacement !== false
    && part.mode === "opaque"
    && near(part.opacity, 1, UNIT_VOXEL_GEOMETRY_TOLERANCE)
    && Math.abs(part.alphaTest) <= UNIT_VOXEL_GEOMETRY_TOLERANCE
    && part.twoSided === false
    && part.unlit === false
    && part.characterSilhouette === false
    && part.animation === null
    && Math.abs(part.depthFade) <= UNIT_VOXEL_GEOMETRY_TOLERANCE
    && part.flame === null
    && part.water === null
    && part.rangeFade === null
    && part.mask === ""
    && part.uvPan.every((value) => Math.abs(value) <= UNIT_VOXEL_GEOMETRY_TOLERANCE)
    && part.maskPan.every((value) => Math.abs(value) <= UNIT_VOXEL_GEOMETRY_TOLERANCE);
}

/**
 * Build the conservative ItemID whitelist from all three loaded libraries.
 * Missing libraries mean no diversion; placeholder geometry is never inferred.
 */
// 中文：综合三个资源库生成保守的物品白名单。
export function buildVoxelEligibleItemIds(
  assets: AssetLookup | null,
  meshes: MeshLibrary | null,
  items: ItemLookup | null,
): number[] {
  if (!assets || !meshes || !items) return [];
  const eligible: number[] = [];
  for (const [itemId, item] of items.byId) {
    if (!Number.isInteger(itemId) || itemId < 0 || itemId > 0xffff) continue;
    if (item.transformMode !== 1 || item.paramScale !== null) continue;
    const parts = assets.partsByItemId.get(itemId);
    if (!parts || parts.length !== 1 || !isVoxelEligiblePart(parts[0])) continue;
    const geometry = meshes.geometryByAssetKey.get(parts[0].assetKey);
    if (!geometry || !hasCanonicalVoxelSurfaceMapping(geometry)) continue;
    eligible.push(itemId);
  }
  return eligible.sort((left, right) => left - right);
}
