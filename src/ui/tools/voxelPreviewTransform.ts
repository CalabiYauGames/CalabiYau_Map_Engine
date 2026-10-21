// 中文：体素预览变换：将 UE 坐标/旋转/缩放换算为场景矩阵并扩展包围盒。
import { Matrix4, Quaternion, Vector3 } from "three";
import { ueRotationToQuaternion } from "../../editor/transform";
import { PLATE_ITEM_ID } from "../../tools/imageMap/plate";

/** The transform fields needed to draw a model plan, kept structural for old worker replies. */
export interface PreviewTransformPlan {
  mins: Float32Array;
  sizes: Float32Array;
  itemIds: Uint16Array;
  /** Actor pivot in map cells, in Unreal XYZ order. */
  positions?: Float32Array;
  /** Actor-local UE scale. */
  scales?: Float32Array;
  /** Per-actor UE pitch/yaw/roll in degrees. */
  rotations?: Float32Array;
}
type Extents = readonly [
  readonly [number, number],
  readonly [number, number],
  readonly [number, number],
];

/** Local mesh extents after Unreal geometry is converted into the scene basis. */
export const CUBE_PREVIEW_EXTENTS: Extents = [[-0.5, 0.5], [0, 1], [-0.5, 0.5]];
export const PLATE_PREVIEW_EXTENTS: Extents = [[0, 0.25], [-0.5, 0.5], [-0.5, 0.5]];

const scratchPosition = new Vector3();
const scratchScale = new Vector3();
const scratchQuaternion = new Quaternion();
const scratchCorner = new Vector3();

function hasFreeTransforms(plan: PreviewTransformPlan, offset: number): boolean {
  return (plan.positions?.length ?? 0) >= offset + 3
    && (plan.scales?.length ?? 0) >= offset + 3
    && (plan.rotations?.length ?? 0) >= offset + 3;
}

/** Compose the same UE-to-scene transform the compiled actor renderer uses. */
export function previewPrimitiveMatrix(
  plan: PreviewTransformPlan,
  primitive: number,
  target = new Matrix4(),
): Matrix4 {
  const offset = primitive * 3;
  if (hasFreeTransforms(plan, offset)) {
    const positions = plan.positions as Float32Array;
    const scales = plan.scales as Float32Array;
    const rotations = plan.rotations as Float32Array;
    scratchPosition.set(-positions[offset], positions[offset + 2], -positions[offset + 1]);
    scratchScale.set(scales[offset], scales[offset + 2], scales[offset + 1]);
    const rotation = ueRotationToQuaternion([
      rotations[offset],
      rotations[offset + 1],
      rotations[offset + 2],
    ]);
    scratchQuaternion.set(rotation[0], rotation[1], rotation[2], rotation[3]);
    return target.compose(scratchPosition, scratchQuaternion, scratchScale);
  }

  // Compatibility with plans produced by a worker from before free primitive
  // transforms existed. Cube origins sit at the centre of their bottom face.
  // 中文：兼容旧版 worker 的产物：仅位置/尺寸，方块原点在底面中心。
  const sizeX = plan.sizes[offset];
  const sizeY = plan.sizes[offset + 1];
  const sizeZ = plan.sizes[offset + 2];
  scratchPosition.set(
    -(plan.mins[offset] + sizeX / 2),
    plan.mins[offset + 2],
    -(plan.mins[offset + 1] + sizeY / 2),
  );
  scratchScale.set(sizeX, sizeZ, sizeY);
  scratchQuaternion.identity();
  return target.compose(scratchPosition, scratchQuaternion, scratchScale);
}

export function previewPrimitiveExtents(itemId: number): Extents {
  return itemId === PLATE_ITEM_ID ? PLATE_PREVIEW_EXTENTS : CUBE_PREVIEW_EXTENTS;
}

/** Expand a scene-space AABB with all eight transformed primitive corners. */
export function expandPreviewBounds(
  matrix: Matrix4,
  itemId: number,
  low: number[],
  high: number[],
): void {
  const extents = previewPrimitiveExtents(itemId);
  for (let corner = 0; corner < 8; corner += 1) {
    scratchCorner.set(
      extents[0][corner & 1],
      extents[1][(corner >> 1) & 1],
      extents[2][(corner >> 2) & 1],
    ).applyMatrix4(matrix);
    for (let axis = 0; axis < 3; axis += 1) {
      const value = scratchCorner.getComponent(axis);
      if (value < low[axis]) low[axis] = value;
      if (value > high[axis]) high[axis] = value;
    }
  }
}
