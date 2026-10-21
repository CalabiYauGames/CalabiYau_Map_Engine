// 中文：圆形画笔的线框几何（平面圆环 / 三向大圆球）。
import { Box3, BufferGeometry, Float32BufferAttribute, Vector3 } from "three";

export type SceneAxis = 0 | 1 | 2;

// 中文：圆形画笔轮廓参数：中心、半径、维度与裁剪范围。
export interface RoundBrushOutline {
  center: Vector3;
  radius: number;
  dimension: "plane" | "volume";
  normalAxis: SceneAxis;
  clip: Box3;
}

const RING_SEGMENTS = 96;
const AXIS_VECTORS = [
  new Vector3(1, 0, 0),
  new Vector3(0, 1, 0),
  new Vector3(0, 0, 1),
] as const;
const CLIP_EPSILON = 1e-9;

function coordinate(vector: Vector3, axis: SceneAxis): number {
  return axis === 0 ? vector.x : axis === 1 ? vector.y : vector.z;
}

/** Clip one line segment to an axis-aligned map extent. */
function clippedSegment(start: Vector3, end: Vector3, clip: Box3): readonly [Vector3, Vector3] | null {
  let enter = 0;
  let exit = 1;
  const delta = end.clone().sub(start);

  for (const axis of [0, 1, 2] as const) {
    const origin = coordinate(start, axis);
    const direction = coordinate(delta, axis);
    const minimum = coordinate(clip.min, axis);
    const maximum = coordinate(clip.max, axis);
    if (Math.abs(direction) <= CLIP_EPSILON) {
      if (origin < minimum - CLIP_EPSILON || origin > maximum + CLIP_EPSILON) return null;
      continue;
    }
    let near = (minimum - origin) / direction;
    let far = (maximum - origin) / direction;
    if (near > far) [near, far] = [far, near];
    enter = Math.max(enter, near);
    exit = Math.min(exit, far);
    if (enter > exit + CLIP_EPSILON) return null;
  }

  const clippedStart = start.clone().addScaledVector(delta, enter);
  const clippedEnd = start.clone().addScaledVector(delta, exit);
  return clippedStart.distanceToSquared(clippedEnd) <= CLIP_EPSILON
    ? null
    : [clippedStart, clippedEnd];
}

function appendRing(
  positions: number[],
  outline: RoundBrushOutline,
  firstAxis: SceneAxis,
  secondAxis: SceneAxis,
): void {
  const first = AXIS_VECTORS[firstAxis];
  const second = AXIS_VECTORS[secondAxis];
  const pointAt = (index: number) => {
    const angle = (index / RING_SEGMENTS) * Math.PI * 2;
    return outline.center.clone()
      .addScaledVector(first, Math.cos(angle) * outline.radius)
      .addScaledVector(second, Math.sin(angle) * outline.radius);
  };
  let before = pointAt(0);
  for (let index = 1; index <= RING_SEGMENTS; index += 1) {
    const after = pointAt(index);
    const segment = clippedSegment(before, after, outline.clip);
    if (segment) positions.push(...segment[0].toArray(), ...segment[1].toArray());
    before = after;
  }
}

/**
 * Fixed-cost round brush wireframe.
 *
 * A planar circle uses one ring on its locked plane. A sphere uses three
 * orthogonal great circles, so it keeps its volume from every camera angle.
 * Segments are clipped after construction instead of scaling the sphere into a
 * clipped bounding box, which would turn edge previews into false ellipsoids.
 */
// 中文：按平面/体积两种模式生成固定段数的圆环线框，线段逐段裁剪。
export function roundBrushGeometry(outline: RoundBrushOutline): BufferGeometry {
  const positions: number[] = [];
  if (outline.dimension === "volume") {
    appendRing(positions, outline, 0, 1);
    appendRing(positions, outline, 0, 2);
    appendRing(positions, outline, 1, 2);
  } else {
    const axes = ([0, 1, 2] as const).filter((axis) => axis !== outline.normalAxis);
    appendRing(positions, outline, axes[0], axes[1]);
  }

  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  return geometry;
}
