/** Number of leading preview actors that stay visible for the current target state. */
export function ghostVisible(hasValidTarget: boolean, persistentCount: number): number | null {
  return hasValidTarget ? null : persistentCount;
}
