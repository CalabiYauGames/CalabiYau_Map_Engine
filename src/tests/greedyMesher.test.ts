import { describe, expect, it } from "vitest";
import { BufferAttribute, BufferGeometry } from "three";
import { emitGreedyGeometry, greedyMesh, type VoxelDescriptor, type VoxelChunkSnapshot } from "../scene/voxels/greedyMesher";
import { hasCanonicalVoxelSurfaceMapping } from "../scene/voxels/voxelEligibility";

const EMPTY: VoxelDescriptor = { occludes: false, faces: [0, 0, 0, 0, 0, 0] };
const SOLID_A: VoxelDescriptor = { occludes: true, faces: [1, 1, 1, 1, 1, 1] };
const SOLID_B: VoxelDescriptor = { occludes: true, faces: [2, 2, 2, 2, 2, 2] };

function snapshot(size: [number, number, number], cells: Array<[number, number, number, number]>): VoxelChunkSnapshot {
  const haloSize = size.map((value) => value + 2) as [number, number, number];
  const halo = new Uint32Array(haloSize[0] * haloSize[1] * haloSize[2]);
  for (const [x, y, z, descriptor] of cells) {
    const at = ((z + 1) * haloSize[1] + (y + 1)) * haloSize[0] + x + 1;
    halo[at] = descriptor;
  }
  return { size, halo, descriptors: [EMPTY, SOLID_A, SOLID_B] };
}

describe("greedyMesh", () => {
  it("reduces a solid volume to six quads", () => {
    const cells: Array<[number, number, number, number]> = [];
    for (let z = 0; z < 4; z += 1) for (let y = 0; y < 4; y += 1) for (let x = 0; x < 4; x += 1) cells.push([x, y, z, 1]);
    const quads = greedyMesh(snapshot([4, 4, 4], cells));
    expect(quads).toHaveLength(6);
    expect(quads.every((quad) => quad.width === 4 && quad.height === 4)).toBe(true);
  });

  it("culls an internal face even when neighbouring surface keys differ", () => {
    const same = greedyMesh(snapshot([2, 1, 1], [[0, 0, 0, 1], [1, 0, 0, 1]]));
    const different = greedyMesh(snapshot([2, 1, 1], [[0, 0, 0, 1], [1, 0, 0, 2]]));
    expect(same).toHaveLength(6);
    expect(different).toHaveLength(10);
    expect(different.filter((quad) => quad.face === 0 || quad.face === 1)).toHaveLength(2);
  });

  it("uses halo occluders without emitting their geometry", () => {
    const input = snapshot([1, 1, 1], [[0, 0, 0, 1]]);
    // Place an occluding voxel immediately outside the home chunk at +X.
    const haloX = input.size[0] + 1;
    const at = ((0 + 1) * (input.size[1] + 2) + (0 + 1)) * (input.size[0] + 2) + haloX;
    input.halo[at] = 2;
    const quads = greedyMesh(input);
    expect(quads).toHaveLength(5);
    expect(quads.some((quad) => quad.face === 1)).toBe(false);
  });

  it("emits outward-facing indexed geometry with tiled UV extents", () => {
    const quads = greedyMesh(snapshot([2, 1, 1], [[0, 0, 0, 1], [1, 0, 0, 1]]));
    const geometry = emitGreedyGeometry(quads).get(1)!;
    expect(geometry.positions).toHaveLength(6 * 4 * 3);
    expect(geometry.indices).toHaveLength(6 * 6);
    expect(Math.max(...geometry.uvs)).toBe(2);
    for (let index = 0; index < geometry.normals.length; index += 3) {
      expect(Math.hypot(geometry.normals[index], geometry.normals[index + 1], geometry.normals[index + 2])).toBe(1);
    }
  });

  it("emits the exact Item 1 UV basis accepted by voxel eligibility", () => {
    const emitted = emitGreedyGeometry(greedyMesh(snapshot([1, 1, 1], [[0, 0, 0, 1]]))).get(1)!;
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(emitted.positions, 3));
    geometry.setAttribute("normal", new BufferAttribute(emitted.normals, 3));
    geometry.setAttribute("uv", new BufferAttribute(emitted.uvs, 2));
    geometry.setIndex(new BufferAttribute(emitted.indices, 1));
    // A grid cell's world cube is centred at (-0.5, 0.5, -0.5); move it back
    // to the bottom-pivot local coordinates used by the source asset proof.
    geometry.translate(0.5, 0, 0.5);

    expect(hasCanonicalVoxelSurfaceMapping(geometry)).toBe(true);
    geometry.dispose();
  });

  it("rejects malformed halo snapshots", () => {
    expect(() => greedyMesh({ size: [1, 1, 1], halo: new Uint32Array(1), descriptors: [EMPTY] })).toThrow(/expected 27/);
  });
});
