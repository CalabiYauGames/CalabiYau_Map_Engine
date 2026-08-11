/**
 * The twelve edges of a box, as line geometry.
 *
 * Shared because two different things draw boxes and neither owns the other:
 * `EditGizmos` outlines the hovered cell, the selection and the buildable
 * volume, and `RegionGizmo` outlines the standing region box. Written as one
 * flat buffer per call rather than an object per box, since a selection may run
 * to hundreds of them.
 */

import { BufferAttribute, BufferGeometry, Box3 } from "three";

/** The twelve edges of a unit box, as index pairs into its eight corners. */
export const BOX_EDGES: readonly (readonly [number, number])[] = [
  [0, 1], [1, 3], [3, 2], [2, 0],
  [4, 5], [5, 7], [7, 6], [6, 4],
  [0, 4], [1, 5], [2, 6], [3, 7],
];

export function writeBoxEdges(target: Float32Array, at: number, box: Box3, inflate: number): void {
  const min = [box.min.x - inflate, box.min.y - inflate, box.min.z - inflate];
  const max = [box.max.x + inflate, box.max.y + inflate, box.max.z + inflate];
  const corner = (index: number): [number, number, number] => [
    (index & 1) ? max[0] : min[0],
    (index & 2) ? max[1] : min[1],
    (index & 4) ? max[2] : min[2],
  ];
  let offset = at;
  for (const [a, b] of BOX_EDGES) {
    target.set(corner(a), offset);
    target.set(corner(b), offset + 3);
    offset += 6;
  }
}

export function edgeGeometry(boxes: readonly Box3[], inflate: number): BufferGeometry {
  const positions = new Float32Array(boxes.length * BOX_EDGES.length * 6);
  boxes.forEach((box, index) => writeBoxEdges(positions, index * BOX_EDGES.length * 6, box, inflate));
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(positions, 3));
  return geometry;
}
