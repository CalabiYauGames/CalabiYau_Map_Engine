// 中文：自由摆放 actor 的动态 BVH——支持增量插入/删除与最近射线求交。
import type { Box3, Ray } from "three";

const DEFAULT_FAT_MARGIN = 0.25;
const ACCEPT_ALL = (): boolean => true;

// 中文：BVH 的叶子条目：actor id + 世界包围盒。
export interface FreeActorBounds {
  id: number;
  bounds: Box3;
}

// 中文：射线命中结果：id、距离（米）与命中面法线。
export interface FreeActorRayHit {
  id: number;
  /** Distance from the ray origin in scene metres. */
  distance: number;
  /** Outward face normal of the actor's world AABB. */
  normal: [number, number, number];
}

/** Optional counters for profiling or structure-aware tests. */
export interface FreeActorRaycastStats {
  nodeTests: number;
  leafTests: number;
}

export interface FreeActorBVHOptions {
  /** Extra metres around each leaf that absorb small edits without reinsertion. */
  fatMargin?: number;
}

interface BoundsValues {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

interface TreeNode extends BoundsValues {
  parent: TreeNode | null;
  left: TreeNode | null;
  right: TreeNode | null;
  height: number;
  /** Null for a branch; every integer, including negative editor IDs, is valid for a leaf. */
  id: number | null;
  /** Smallest leaf ID below this node, used only to make equal-cost choices stable. */
  minId: number;
  actualMinX: number;
  actualMinY: number;
  actualMinZ: number;
  actualMaxX: number;
  actualMaxY: number;
  actualMaxZ: number;
}

interface BuildLeaf {
  node: TreeNode;
  morton: number;
}

interface RayInterval {
  near: number;
  far: number;
  nearAxis: number;
  nearSign: number;
  farAxis: number;
  farSign: number;
}

function isLeaf(node: TreeNode): boolean {
  return node.id !== null;
}

function surfaceArea(node: BoundsValues): number {
  const x = node.maxX - node.minX;
  const y = node.maxY - node.minY;
  const z = node.maxZ - node.minZ;
  return 2 * (x * y + y * z + z * x);
}

function combinedArea(left: BoundsValues, right: BoundsValues): number {
  const x = Math.max(left.maxX, right.maxX) - Math.min(left.minX, right.minX);
  const y = Math.max(left.maxY, right.maxY) - Math.min(left.minY, right.minY);
  const z = Math.max(left.maxZ, right.maxZ) - Math.min(left.minZ, right.minZ);
  return 2 * (x * y + y * z + z * x);
}

function readBounds(id: number, bounds: Box3): BoundsValues {
  if (!Number.isSafeInteger(id)) throw new TypeError(`Invalid free actor id: ${id}`);
  const values = [
    bounds.min.x,
    bounds.min.y,
    bounds.min.z,
    bounds.max.x,
    bounds.max.y,
    bounds.max.z,
  ];
  if (!values.every(Number.isFinite)
    || bounds.min.x > bounds.max.x
    || bounds.min.y > bounds.max.y
    || bounds.min.z > bounds.max.z) {
    throw new RangeError(`Invalid world bounds for free actor ${id}`);
  }
  return {
    minX: bounds.min.x,
    minY: bounds.min.y,
    minZ: bounds.min.z,
    maxX: bounds.max.x,
    maxY: bounds.max.y,
    maxZ: bounds.max.z,
  };
}

function expandMorton10(value: number): number {
  let expanded = value & 0x3ff;
  expanded = (expanded | (expanded << 16)) & 0x030000ff;
  expanded = (expanded | (expanded << 8)) & 0x0300f00f;
  expanded = (expanded | (expanded << 4)) & 0x030c30c3;
  expanded = (expanded | (expanded << 2)) & 0x09249249;
  return expanded;
}

function morton3(x: number, y: number, z: number): number {
  return (expandMorton10(x) | (expandMorton10(y) << 1) | (expandMorton10(z) << 2)) >>> 0;
}

function quantize(value: number, min: number, extent: number): number {
  if (extent === 0) return 0;
  return Math.max(0, Math.min(1023, Math.floor(((value - min) / extent) * 1023)));
}

function clipSlab(
  min: number,
  max: number,
  origin: number,
  direction: number,
  axis: number,
  interval: RayInterval,
): boolean {
  if (direction === 0) return origin >= min && origin <= max;
  let near = (min - origin) / direction;
  let far = (max - origin) / direction;
  let nearSign = -1;
  let farSign = 1;
  if (near > far) {
    [near, far] = [far, near];
    [nearSign, farSign] = [farSign, nearSign];
  }
  if (near > interval.near) {
    interval.near = near;
    interval.nearAxis = axis;
    interval.nearSign = nearSign;
  }
  if (far < interval.far) {
    interval.far = far;
    interval.farAxis = axis;
    interval.farSign = farSign;
  }
  return interval.near <= interval.far;
}

function intersectBounds(
  node: TreeNode,
  actual: boolean,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  interval: RayInterval,
): boolean {
  interval.near = Number.NEGATIVE_INFINITY;
  interval.far = Number.POSITIVE_INFINITY;
  interval.nearAxis = -1;
  interval.nearSign = 0;
  interval.farAxis = -1;
  interval.farSign = 0;
  const minX = actual ? node.actualMinX : node.minX;
  const minY = actual ? node.actualMinY : node.minY;
  const minZ = actual ? node.actualMinZ : node.minZ;
  const maxX = actual ? node.actualMaxX : node.maxX;
  const maxY = actual ? node.actualMaxY : node.maxY;
  const maxZ = actual ? node.actualMaxZ : node.maxZ;
  return clipSlab(minX, maxX, ox, dx, 0, interval)
    && clipSlab(minY, maxY, oy, dy, 1, interval)
    && clipSlab(minZ, maxZ, oz, dz, 2, interval);
}

function entryDistance(
  node: TreeNode,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDistance: number,
  interval: RayInterval,
): number {
  if (!intersectBounds(node, false, ox, oy, oz, dx, dy, dz, interval) || interval.far < 0) {
    return Number.POSITIVE_INFINITY;
  }
  const distance = Math.max(0, interval.near);
  return distance <= maxDistance ? distance : Number.POSITIVE_INFINITY;
}

function surfaceDistance(
  node: TreeNode,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxDistance: number,
  interval: RayInterval,
  normal: [number, number, number],
): number {
  if (!intersectBounds(node, true, ox, oy, oz, dx, dy, dz, interval) || interval.far < 0) {
    return Number.POSITIVE_INFINITY;
  }
  const entering = interval.near >= 0;
  const distance = entering ? interval.near : interval.far;
  if (distance > maxDistance) return Number.POSITIVE_INFINITY;
  const axis = entering ? interval.nearAxis : interval.farAxis;
  const sign = entering ? interval.nearSign : interval.farSign;
  normal[0] = axis === 0 ? sign : 0;
  normal[1] = axis === 1 ? sign : 0;
  normal[2] = axis === 2 ? sign : 0;
  return distance === 0 ? 0 : distance;
}

/**
 * Dynamic broadphase for freely placed actors.
 *
 * `build` Morton-sorts leaves and creates a balanced tree in O(n log n).
 * A refit contained by its fat leaf is O(1); a larger move, insertion or
 * removal updates one balanced ancestor path in O(log n). A nearest ray query
 * is normally O(log n + k), where k is the number of overlapping candidates,
 * with the unavoidable O(n) worst case when every AABB overlaps the ray.
 */
// 中文：自由 actor 的动态最近邻查询加速结构（Morton 排序建树 + 平衡更新）。
export class FreeActorBVH {
  private readonly fatMargin: number;
  private readonly leaves = new Map<number, TreeNode>();
  private readonly freeNodes: TreeNode[] = [];
  private root: TreeNode | null = null;

  constructor(options: FreeActorBVHOptions = {}) {
    const margin = options.fatMargin ?? DEFAULT_FAT_MARGIN;
    if (!Number.isFinite(margin) || margin < 0) throw new RangeError(`Invalid BVH fat margin: ${margin}`);
    this.fatMargin = margin;
  }

  get size(): number { return this.leaves.size; }
  get height(): number { return this.root?.height ?? 0; }

  has(id: number): boolean {
    return this.leaves.has(id);
  }

  boundsOf(id: number, target: Box3): boolean {
    const leaf = this.leaves.get(id);
    if (!leaf) return false;
    target.min.set(leaf.actualMinX, leaf.actualMinY, leaf.actualMinZ);
    target.max.set(leaf.actualMaxX, leaf.actualMaxY, leaf.actualMaxZ);
    return true;
  }

  /** Replace the complete index with one spatially ordered, balanced tree. */
  // 中文：O(n log n) 重建整棵树（Morton 排序后递归二分）。
  build(entries: Iterable<FreeActorBounds>): void {
    const pending: Array<{ id: number; bounds: BoundsValues }> = [];
    const ids = new Set<number>();
    for (const entry of entries) {
      if (ids.has(entry.id)) throw new Error(`Duplicate free actor id: ${entry.id}`);
      ids.add(entry.id);
      pending.push({ id: entry.id, bounds: readBounds(entry.id, entry.bounds) });
    }

    this.clear();
    if (pending.length === 0) return;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    for (const entry of pending) {
      const x = (entry.bounds.minX + entry.bounds.maxX) * 0.5;
      const y = (entry.bounds.minY + entry.bounds.maxY) * 0.5;
      const z = (entry.bounds.minZ + entry.bounds.maxZ) * 0.5;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      maxZ = Math.max(maxZ, z);
    }
    const extentX = maxX - minX;
    const extentY = maxY - minY;
    const extentZ = maxZ - minZ;
    const ordered: BuildLeaf[] = pending.map((entry) => {
      const leaf = this.allocateNode();
      this.setLeaf(leaf, entry.id, entry.bounds);
      this.leaves.set(entry.id, leaf);
      const x = (entry.bounds.minX + entry.bounds.maxX) * 0.5;
      const y = (entry.bounds.minY + entry.bounds.maxY) * 0.5;
      const z = (entry.bounds.minZ + entry.bounds.maxZ) * 0.5;
      return {
        node: leaf,
        morton: morton3(
          quantize(x, minX, extentX),
          quantize(y, minY, extentY),
          quantize(z, minZ, extentZ),
        ),
      };
    });
    ordered.sort((left, right) => left.morton - right.morton || left.node.id! - right.node.id!);
    this.root = this.buildRange(ordered, 0, ordered.length, null);
  }

  /** Insert a new leaf or incrementally refit the existing one. */
  // 中文：新增叶子或就地更新；小移动仅需 refit。
  upsert(id: number, bounds: Box3): void {
    const values = readBounds(id, bounds);
    const existing = this.leaves.get(id);
    if (existing) {
      this.refitLeaf(existing, values);
      return;
    }
    const leaf = this.allocateNode();
    this.setLeaf(leaf, id, values);
    this.leaves.set(id, leaf);
    this.insertLeaf(leaf);
  }

  /** Update an existing leaf; returns false without inserting when the ID is absent. */
  refit(id: number, bounds: Box3): boolean {
    const leaf = this.leaves.get(id);
    if (!leaf) return false;
    this.refitLeaf(leaf, readBounds(id, bounds));
    return true;
  }

  remove(id: number): boolean {
    const leaf = this.leaves.get(id);
    if (!leaf) return false;
    this.leaves.delete(id);
    this.detachLeaf(leaf);
    this.releaseNode(leaf);
    return true;
  }

  clear(): void {
    if (this.root) {
      const stack = [this.root];
      while (stack.length > 0) {
        const node = stack.pop()!;
        if (node.left) stack.push(node.left);
        if (node.right) stack.push(node.right);
        this.releaseNode(node);
      }
    }
    this.root = null;
    this.leaves.clear();
  }

  /**
   * Return the nearest AABB surface hit, limited inclusively by `maxDistance`.
   *
   * Directions are normalized internally so the returned distance is in world
   * metres. When the origin is inside a box, the hit is its forward exit face,
   * matching Three's `Ray.intersectBox` semantics. Equal-distance hits resolve
   * to the smaller actor ID, independent of tree shape.
   */
  // 中文：返回最近的 AABB 表面命中；按距离裁剪并按 id 定序。
  raycastNearest(
    ray: Ray,
    maxDistance = Number.POSITIVE_INFINITY,
    accept: (id: number) => boolean = ACCEPT_ALL,
    stats?: FreeActorRaycastStats,
  ): FreeActorRayHit | null {
    if (stats) {
      stats.nodeTests = 0;
      stats.leafTests = 0;
    }
    const root = this.root;
    const { x: ox, y: oy, z: oz } = ray.origin;
    const sourceDirection = ray.direction;
    const length = Math.hypot(sourceDirection.x, sourceDirection.y, sourceDirection.z);
    if (!root
      || !Number.isFinite(ox)
      || !Number.isFinite(oy)
      || !Number.isFinite(oz)
      || !Number.isFinite(sourceDirection.x)
      || !Number.isFinite(sourceDirection.y)
      || !Number.isFinite(sourceDirection.z)
      || !Number.isFinite(length)
      || length === 0
      || Number.isNaN(maxDistance)
      || maxDistance < 0) return null;
    const dx = sourceDirection.x / length;
    const dy = sourceDirection.y / length;
    const dz = sourceDirection.z / length;
    const interval: RayInterval = {
      near: 0,
      far: 0,
      nearAxis: -1,
      nearSign: 0,
      farAxis: -1,
      farSign: 0,
    };
    const rootDistance = entryDistance(root, ox, oy, oz, dx, dy, dz, maxDistance, interval);
    if (stats) stats.nodeTests = 1;
    if (!Number.isFinite(rootDistance)) return null;

    const nodes: TreeNode[] = [root];
    const distances: number[] = [rootDistance];
    const candidateNormal: [number, number, number] = [0, 0, 0];
    let bestDistance = maxDistance;
    let bestId: number | null = null;
    let bestNormalX = 0;
    let bestNormalY = 0;
    let bestNormalZ = 0;

    while (nodes.length > 0) {
      const node = nodes.pop()!;
      const lowerBound = distances.pop()!;
      if (lowerBound > bestDistance) continue;
      if (isLeaf(node)) {
        if (stats) stats.leafTests += 1;
        if (!accept(node.id!)) continue;
        const distance = surfaceDistance(
          node,
          ox,
          oy,
          oz,
          dx,
          dy,
          dz,
          bestDistance,
          interval,
          candidateNormal,
        );
        if (!Number.isFinite(distance)) continue;
        if (distance < bestDistance || (distance === bestDistance && (bestId === null || node.id! < bestId))) {
          bestDistance = distance;
          bestId = node.id!;
          bestNormalX = candidateNormal[0];
          bestNormalY = candidateNormal[1];
          bestNormalZ = candidateNormal[2];
        }
        continue;
      }

      const left = node.left!;
      const right = node.right!;
      const leftDistance = entryDistance(left, ox, oy, oz, dx, dy, dz, bestDistance, interval);
      const rightDistance = entryDistance(right, ox, oy, oz, dx, dy, dz, bestDistance, interval);
      if (stats) stats.nodeTests += 2;
      const leftFirst = leftDistance < rightDistance
        || (leftDistance === rightDistance && left.minId <= right.minId);
      const nearNode = leftFirst ? left : right;
      const nearDistance = leftFirst ? leftDistance : rightDistance;
      const farNode = leftFirst ? right : left;
      const farDistance = leftFirst ? rightDistance : leftDistance;
      if (Number.isFinite(farDistance)) {
        nodes.push(farNode);
        distances.push(farDistance);
      }
      if (Number.isFinite(nearDistance)) {
        nodes.push(nearNode);
        distances.push(nearDistance);
      }
    }

    return bestId === null ? null : {
      id: bestId,
      distance: bestDistance,
      normal: [bestNormalX, bestNormalY, bestNormalZ],
    };
  }

  private allocateNode(): TreeNode {
    return this.freeNodes.pop() ?? {
      parent: null,
      left: null,
      right: null,
      height: 0,
      id: null,
      minId: 0,
      minX: 0,
      minY: 0,
      minZ: 0,
      maxX: 0,
      maxY: 0,
      maxZ: 0,
      actualMinX: 0,
      actualMinY: 0,
      actualMinZ: 0,
      actualMaxX: 0,
      actualMaxY: 0,
      actualMaxZ: 0,
    };
  }

  private releaseNode(node: TreeNode): void {
    node.parent = null;
    node.left = null;
    node.right = null;
    node.id = null;
    node.height = 0;
    this.freeNodes.push(node);
  }

  private setLeaf(node: TreeNode, id: number, bounds: BoundsValues): void {
    node.parent = null;
    node.left = null;
    node.right = null;
    node.height = 0;
    node.id = id;
    node.minId = id;
    node.actualMinX = bounds.minX;
    node.actualMinY = bounds.minY;
    node.actualMinZ = bounds.minZ;
    node.actualMaxX = bounds.maxX;
    node.actualMaxY = bounds.maxY;
    node.actualMaxZ = bounds.maxZ;
    node.minX = bounds.minX - this.fatMargin;
    node.minY = bounds.minY - this.fatMargin;
    node.minZ = bounds.minZ - this.fatMargin;
    node.maxX = bounds.maxX + this.fatMargin;
    node.maxY = bounds.maxY + this.fatMargin;
    node.maxZ = bounds.maxZ + this.fatMargin;
  }

  private updateBranch(node: TreeNode): void {
    const left = node.left!;
    const right = node.right!;
    node.minX = Math.min(left.minX, right.minX);
    node.minY = Math.min(left.minY, right.minY);
    node.minZ = Math.min(left.minZ, right.minZ);
    node.maxX = Math.max(left.maxX, right.maxX);
    node.maxY = Math.max(left.maxY, right.maxY);
    node.maxZ = Math.max(left.maxZ, right.maxZ);
    node.height = 1 + Math.max(left.height, right.height);
    node.minId = Math.min(left.minId, right.minId);
  }

  private buildRange(ordered: BuildLeaf[], start: number, end: number, parent: TreeNode | null): TreeNode {
    if (end - start === 1) {
      const leaf = ordered[start].node;
      leaf.parent = parent;
      return leaf;
    }
    const branch = this.allocateNode();
    branch.id = null;
    branch.parent = parent;
    const middle = start + Math.floor((end - start) / 2);
    branch.left = this.buildRange(ordered, start, middle, branch);
    branch.right = this.buildRange(ordered, middle, end, branch);
    this.updateBranch(branch);
    return branch;
  }

  private refitLeaf(leaf: TreeNode, bounds: BoundsValues): void {
    leaf.actualMinX = bounds.minX;
    leaf.actualMinY = bounds.minY;
    leaf.actualMinZ = bounds.minZ;
    leaf.actualMaxX = bounds.maxX;
    leaf.actualMaxY = bounds.maxY;
    leaf.actualMaxZ = bounds.maxZ;
    if (leaf.minX <= bounds.minX
      && leaf.minY <= bounds.minY
      && leaf.minZ <= bounds.minZ
      && leaf.maxX >= bounds.maxX
      && leaf.maxY >= bounds.maxY
      && leaf.maxZ >= bounds.maxZ) return;
    this.detachLeaf(leaf);
    leaf.minX = bounds.minX - this.fatMargin;
    leaf.minY = bounds.minY - this.fatMargin;
    leaf.minZ = bounds.minZ - this.fatMargin;
    leaf.maxX = bounds.maxX + this.fatMargin;
    leaf.maxY = bounds.maxY + this.fatMargin;
    leaf.maxZ = bounds.maxZ + this.fatMargin;
    this.insertLeaf(leaf);
  }

  private insertLeaf(leaf: TreeNode): void {
    if (!this.root) {
      this.root = leaf;
      leaf.parent = null;
      return;
    }

    let sibling = this.root;
    while (!isLeaf(sibling)) {
      const left = sibling.left!;
      const right = sibling.right!;
      const combined = combinedArea(sibling, leaf);
      const inheritance = 2 * (combined - surfaceArea(sibling));
      const leftCombined = combinedArea(left, leaf);
      const rightCombined = combinedArea(right, leaf);
      const leftCost = (isLeaf(left) ? leftCombined : leftCombined - surfaceArea(left)) + inheritance;
      const rightCost = (isLeaf(right) ? rightCombined : rightCombined - surfaceArea(right)) + inheritance;
      if (2 * combined < leftCost && 2 * combined < rightCost) break;
      sibling = leftCost < rightCost || (leftCost === rightCost && left.minId <= right.minId) ? left : right;
    }

    const previousParent = sibling.parent;
    const parent = this.allocateNode();
    parent.id = null;
    parent.parent = previousParent;
    parent.left = sibling;
    parent.right = leaf;
    sibling.parent = parent;
    leaf.parent = parent;
    this.updateBranch(parent);
    if (!previousParent) this.root = parent;
    else if (previousParent.left === sibling) previousParent.left = parent;
    else previousParent.right = parent;

    let ancestor = parent.parent;
    while (ancestor) {
      const balanced = this.balance(ancestor);
      this.updateBranch(balanced);
      ancestor = balanced.parent;
    }
  }

  private detachLeaf(leaf: TreeNode): void {
    if (leaf === this.root) {
      this.root = null;
      leaf.parent = null;
      return;
    }
    const parent = leaf.parent!;
    const sibling = parent.left === leaf ? parent.right! : parent.left!;
    const grandparent = parent.parent;
    if (!grandparent) {
      this.root = sibling;
      sibling.parent = null;
    } else {
      if (grandparent.left === parent) grandparent.left = sibling;
      else grandparent.right = sibling;
      sibling.parent = grandparent;
    }
    leaf.parent = null;
    this.releaseNode(parent);

    let ancestor = grandparent;
    while (ancestor) {
      const balanced = this.balance(ancestor);
      this.updateBranch(balanced);
      ancestor = balanced.parent;
    }
  }

  /** One AVL-style rotation from Box2D's dynamic-tree balancing scheme. */
  private balance(node: TreeNode): TreeNode {
    if (isLeaf(node) || node.height < 2) return node;
    const left = node.left!;
    const right = node.right!;
    const difference = right.height - left.height;

    if (difference > 1) {
      const rightLeft = right.left!;
      const rightRight = right.right!;
      const previousParent = node.parent;
      right.left = node;
      right.parent = previousParent;
      node.parent = right;
      if (!previousParent) this.root = right;
      else if (previousParent.left === node) previousParent.left = right;
      else previousParent.right = right;

      if (rightLeft.height > rightRight.height
        || (rightLeft.height === rightRight.height && rightLeft.minId <= rightRight.minId)) {
        right.right = rightLeft;
        rightLeft.parent = right;
        node.right = rightRight;
        rightRight.parent = node;
      } else {
        right.right = rightRight;
        rightRight.parent = right;
        node.right = rightLeft;
        rightLeft.parent = node;
      }
      this.updateBranch(node);
      this.updateBranch(right);
      return right;
    }

    if (difference < -1) {
      const leftLeft = left.left!;
      const leftRight = left.right!;
      const previousParent = node.parent;
      left.right = node;
      left.parent = previousParent;
      node.parent = left;
      if (!previousParent) this.root = left;
      else if (previousParent.left === node) previousParent.left = left;
      else previousParent.right = left;

      if (leftLeft.height > leftRight.height
        || (leftLeft.height === leftRight.height && leftLeft.minId <= leftRight.minId)) {
        left.left = leftLeft;
        leftLeft.parent = left;
        node.left = leftRight;
        leftRight.parent = node;
      } else {
        left.left = leftRight;
        leftRight.parent = left;
        node.left = leftLeft;
        leftLeft.parent = node;
      }
      this.updateBranch(node);
      this.updateBranch(left);
      return left;
    }

    return node;
  }
}
