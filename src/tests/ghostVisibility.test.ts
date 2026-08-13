import { describe, expect, it } from "vitest";
import { ghostVisible } from "../scene/edit/ghostVisibility";

describe("placement ghost visibility", () => {
  it("hides an ordinary single preview without a valid placement target", () => {
    expect(ghostVisible(false, 0)).toBe(0);
  });

  it("keeps only the fixed kit half visible without a valid placement target", () => {
    expect(ghostVisible(false, 1)).toBe(1);
  });

  it("shows every preview actor while the pointer has a valid placement target", () => {
    expect(ghostVisible(true, 0)).toBeNull();
    expect(ghostVisible(true, 1)).toBeNull();
  });
});
