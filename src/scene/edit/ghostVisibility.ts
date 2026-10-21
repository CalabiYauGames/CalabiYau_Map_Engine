// 中文：预览幽灵的可见数量：目标有效时显示全部，否则只保留常驻部分。
/** Number of leading preview actors that stay visible for the current target state. */
export function ghostVisible(hasValidTarget: boolean, persistentCount: number): number | null {
  return hasValidTarget ? null : persistentCount;
}
