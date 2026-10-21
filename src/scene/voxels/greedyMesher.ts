// 中文：体素贪心网格化：合并同表面矩形面片，再输出索引几何。
export type VoxelFace = 0 | 1 | 2 | 3 | 4 | 5;

// 中文：单个体素描述子：是否遮挡邻面，以及六个方向的合并 key。
export interface VoxelDescriptor {
  /** Whether an adjacent opaque voxel may omit the face between them. */
  occludes: boolean;
  /** Merge key per -X, +X, -Y, +Y, -Z and +Z face. Zero emits no face. */
  faces: readonly [number, number, number, number, number, number];
}

// 中文：块快照：尺寸 + 带一圈 halo 的描述子索引。
export interface VoxelChunkSnapshot {
  /** Home-cell dimensions. The halo is one cell larger on every side. */
  size: readonly [number, number, number];
  /** Descriptor ids laid out X-fastest over `(size + 2)` on every axis. */
  halo: Uint32Array;
  /** Descriptor zero is conventionally empty. Missing ids are treated empty. */
  descriptors: readonly VoxelDescriptor[];
}

// 中文：贪心合并后的矩形面片（含所在轴与宽高）。
export interface GreedyQuad {
  face: VoxelFace;
  mergeKey: number;
  /** Grid-local corner on the face plane. */
  origin: [number, number, number];
  uAxis: 0 | 1 | 2;
  vAxis: 0 | 1 | 2;
  width: number;
  height: number;
}

export interface VoxelGeometryData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  indices: Uint16Array;
}

const AXIS_NORMALS: readonly [readonly [number, number, number], readonly [number, number, number]][] = [
  [[-1, 0, 0], [1, 0, 0]],
  [[0, -1, 0], [0, 1, 0]],
  [[0, 0, -1], [0, 0, 1]],
];

function haloOffset(x: number, y: number, z: number, width: number, depth: number): number {
  return (z * depth + y) * width + x;
}

function descriptorAt(snapshot: VoxelChunkSnapshot, x: number, y: number, z: number): VoxelDescriptor | undefined {
  const width = snapshot.size[0] + 2;
  const depth = snapshot.size[1] + 2;
  const id = snapshot.halo[haloOffset(x + 1, y + 1, z + 1, width, depth)];
  return snapshot.descriptors[id];
}

/** Generate maximal same-surface rectangles for every exposed voxel face. */
// 中文：对每个外露面生成最大同材质矩形（贪心算法）。
export function greedyMesh(snapshot: VoxelChunkSnapshot): GreedyQuad[] {
  const dims = snapshot.size;
  const expected = (dims[0] + 2) * (dims[1] + 2) * (dims[2] + 2);
  if (snapshot.halo.length !== expected) {
    throw new Error(`Voxel halo has ${snapshot.halo.length} cells; expected ${expected}`);
  }
  if (dims.some((value) => !Number.isInteger(value) || value <= 0 || value > 16)) {
    throw new Error(`Invalid voxel chunk size: ${dims.join("x")}`);
  }

  const quads: GreedyQuad[] = [];
  for (let axis = 0 as 0 | 1 | 2; axis < 3; axis = (axis + 1) as 0 | 1 | 2) {
    for (let side = 0 as 0 | 1; side < 2; side = (side + 1) as 0 | 1) {
      const face = (axis * 2 + side) as VoxelFace;
      // The grid-to-scene basis is a reflection. u x v = -normal in grid
      // therefore becomes the outward normal after conversion to scene axes.
      const uAxis = (side === 0 ? (axis + 1) % 3 : (axis + 2) % 3) as 0 | 1 | 2;
      const vAxis = (side === 0 ? (axis + 2) % 3 : (axis + 1) % 3) as 0 | 1 | 2;
      const width = dims[uAxis];
      const height = dims[vAxis];
      const mask = new Uint32Array(width * height);
      const cell = [0, 0, 0] as [number, number, number];

      for (let slice = 0; slice < dims[axis]; slice += 1) {
        mask.fill(0);
        for (let v = 0; v < height; v += 1) {
          for (let u = 0; u < width; u += 1) {
            cell[axis] = slice;
            cell[uAxis] = u;
            cell[vAxis] = v;
            const descriptor = descriptorAt(snapshot, cell[0], cell[1], cell[2]);
            const mergeKey = descriptor?.faces[face] ?? 0;
            if (mergeKey === 0) continue;
            const neighbour = [...cell] as [number, number, number];
            neighbour[axis] += side === 0 ? -1 : 1;
            if (descriptorAt(snapshot, neighbour[0], neighbour[1], neighbour[2])?.occludes) continue;
            mask[v * width + u] = mergeKey;
          }
        }

        for (let v = 0; v < height; v += 1) {
          for (let u = 0; u < width;) {
            const mergeKey = mask[v * width + u];
            if (mergeKey === 0) {
              u += 1;
              continue;
            }
            let spanU = 1;
            while (u + spanU < width && mask[v * width + u + spanU] === mergeKey) spanU += 1;
            let spanV = 1;
            rows: while (v + spanV < height) {
              for (let offset = 0; offset < spanU; offset += 1) {
                if (mask[(v + spanV) * width + u + offset] !== mergeKey) break rows;
              }
              spanV += 1;
            }
            for (let clearV = 0; clearV < spanV; clearV += 1) {
              mask.fill(0, (v + clearV) * width + u, (v + clearV) * width + u + spanU);
            }
            const origin = [0, 0, 0] as [number, number, number];
            origin[axis] = slice + side;
            origin[uAxis] = u;
            origin[vAxis] = v;
            quads.push({ face, mergeKey, origin, uAxis, vAxis, width: spanU, height: spanV });
            u += spanU;
          }
        }
      }
    }
  }
  return quads;
}

function gridPointToScene(point: readonly [number, number, number]): [number, number, number] {
  return [-point[0], point[2], -point[1]];
}

function gridNormalToScene(normal: readonly [number, number, number]): [number, number, number] {
  return [-normal[0], normal[2], -normal[1]];
}

/** Item 1's authored face orientation, expressed in each greedy quad's axes. */
function canonicalQuadUvs(quad: GreedyQuad): readonly [number, number, number, number, number, number, number, number] {
  const width = quad.width;
  const height = quad.height;
  switch (quad.face) {
    case 0: return [0, height, width, height, width, 0, 0, 0];
    case 1: return [height, width, height, 0, 0, 0, 0, width];
    case 2: return [height, width, height, 0, 0, 0, 0, width];
    case 3: return [0, height, width, height, width, 0, 0, 0];
    case 4: return [0, height, width, height, width, 0, 0, 0];
    case 5: return [0, 0, 0, width, height, width, height, 0];
  }
}

/** Build one indexed geometry per merge key; four vertices and six indices per quad. */
// 中文：将矩形面片转换为按合并 key 分组的顶点/索引数据。
export function emitGreedyGeometry(quads: readonly GreedyQuad[]): Map<number, VoxelGeometryData> {
  const byKey = new Map<number, GreedyQuad[]>();
  for (const quad of quads) {
    const list = byKey.get(quad.mergeKey);
    if (list) list.push(quad);
    else byKey.set(quad.mergeKey, [quad]);
  }
  const geometries = new Map<number, VoxelGeometryData>();
  for (const [mergeKey, list] of byKey) {
    if (list.length * 4 > 0xffff) throw new Error(`Voxel surface ${mergeKey} exceeds Uint16 vertex capacity`);
    const positions = new Float32Array(list.length * 4 * 3);
    const normals = new Float32Array(list.length * 4 * 3);
    const uvs = new Float32Array(list.length * 4 * 2);
    const indices = new Uint16Array(list.length * 6);
    list.forEach((quad, quadIndex) => {
      const u = [0, 0, 0] as [number, number, number];
      const v = [0, 0, 0] as [number, number, number];
      u[quad.uAxis] = quad.width;
      v[quad.vAxis] = quad.height;
      const corners = [
        quad.origin,
        quad.origin.map((value, axis) => value + u[axis]) as [number, number, number],
        quad.origin.map((value, axis) => value + u[axis] + v[axis]) as [number, number, number],
        quad.origin.map((value, axis) => value + v[axis]) as [number, number, number],
      ];
      const normal = gridNormalToScene(AXIS_NORMALS[Math.floor(quad.face / 2)][quad.face & 1]);
      corners.forEach((corner, cornerIndex) => {
        positions.set(gridPointToScene(corner), (quadIndex * 4 + cornerIndex) * 3);
        normals.set(normal, (quadIndex * 4 + cornerIndex) * 3);
      });
      uvs.set(canonicalQuadUvs(quad), quadIndex * 8);
      const base = quadIndex * 4;
      indices.set([base, base + 1, base + 2, base, base + 2, base + 3], quadIndex * 6);
    });
    geometries.set(mergeKey, { positions, normals, uvs, indices });
  }
  return geometries;
}
