// 中文：单指触摸仲裁：区分场景点击/拖拽与双指相机手势的首次接触。
export interface PrimaryPointerInput {
  pointerId: number;
  clientX: number;
  clientY: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}

export type PrimaryTouchMove =
  | "ignored"
  | "pending"
  | { kind: "start"; input: PrimaryPointerInput };

export type PrimaryTouchEnd =
  | "ignored"
  | { kind: "tap"; input: PrimaryPointerInput }
  | { kind: "finish" };

/**
 * Resolves the deliberate ambiguity between a one-finger scene action and the
 * first half of a two-finger camera gesture.
 *
 * A contact remains reversible inside tap slop. Crossing slop locks it to the
 * scene; a later finger is then ignored by the scene rather than retroactively
 * cancelling edits that may already have landed.
 */
// 中文：在滑动容差内保持可逆，超出后锁定为场景操作。
export class PrimaryTouchArbiter {
  private pending: PrimaryPointerInput | null = null;
  private activePointerId: number | null = null;

  constructor(private readonly slopPixels: number) {}

  begin(input: PrimaryPointerInput): boolean {
    if (this.pending || this.activePointerId !== null) return false;
    this.pending = input;
    return true;
  }

  move(pointerId: number, clientX: number, clientY: number): PrimaryTouchMove {
    const pending = this.pending;
    if (!pending || pending.pointerId !== pointerId) return "ignored";
    if (Math.hypot(clientX - pending.clientX, clientY - pending.clientY) <= this.slopPixels) {
      return "pending";
    }
    this.pending = null;
    this.activePointerId = pointerId;
    return { kind: "start", input: pending };
  }

  end(pointerId: number): PrimaryTouchEnd {
    if (this.pending?.pointerId === pointerId) {
      const input = this.pending;
      this.pending = null;
      return { kind: "tap", input };
    }
    if (this.activePointerId === pointerId) {
      this.activePointerId = null;
      return { kind: "finish" };
    }
    return "ignored";
  }

  cancel(pointerId: number): boolean {
    if (this.pending?.pointerId === pointerId) {
      this.pending = null;
      return true;
    }
    if (this.activePointerId === pointerId) {
      this.activePointerId = null;
      return true;
    }
    return false;
  }

  /** The camera may claim only while the first contact is still reversible. */
  // 中文：相机仅能在首次接触仍可逆时接管。
  claimCamera(): boolean {
    if (this.activePointerId !== null) return false;
    this.pending = null;
    return true;
  }

  clear(): void {
    this.pending = null;
    this.activePointerId = null;
  }
}
