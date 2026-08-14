import { Box3, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { roundBrushGeometry, type RoundBrushOutline } from "../scene/edit/roundBrushGeometry";

function coordinates(outline: RoundBrushOutline): readonly [number[], number[], number[]] {
  const geometry = roundBrushGeometry(outline);
  const values = Array.from(geometry.getAttribute("position").array as ArrayLike<number>);
  geometry.dispose();
  return [
    values.filter((_, index) => index % 3 === 0),
    values.filter((_, index) => index % 3 === 1),
    values.filter((_, index) => index % 3 === 2),
  ];
}

describe("aggregate round brush geometry", () => {
  it("draws a clipped size-53 sphere instead of its bounding box", () => {
    const clip = new Box3(new Vector3(-30, 0, -30), new Vector3(30, 27, 30));
    const axes = coordinates({
      center: new Vector3(0, 0.5, 0),
      radius: 26.5,
      dimension: "volume",
      normalAxis: 1,
      clip,
    });

    for (let axis = 0; axis < 3; axis += 1) {
      expect(new Set(axes[axis].map((value) => value.toFixed(4))).size).toBeGreaterThan(20);
      expect(Math.min(...axes[axis])).toBeGreaterThanOrEqual(clip.min.getComponent(axis) - 1e-5);
      expect(Math.max(...axes[axis])).toBeLessThanOrEqual(clip.max.getComponent(axis) + 1e-5);
    }
    expect(Math.min(...axes[1])).toBeCloseTo(0, 5);
    expect(Math.max(...axes[1])).toBeCloseTo(27, 5);
  });

  it.each([0, 1, 2] as const)("keeps a planar circle on scene axis %s", (normalAxis) => {
    const center = new Vector3(2, 3, 4);
    const axes = coordinates({
      center,
      radius: 8.5,
      dimension: "plane",
      normalAxis,
      clip: new Box3(new Vector3(-20, -20, -20), new Vector3(20, 20, 20)),
    });

    expect(new Set(axes[normalAxis])).toEqual(new Set([center.getComponent(normalAxis)]));
    expect(axes[(normalAxis + 1) % 3].length).toBeGreaterThan(0);
  });

  it("keeps preview complexity independent of brush volume", () => {
    const clip = new Box3(new Vector3(-200, -200, -200), new Vector3(200, 200, 200));
    const small = coordinates({
      center: new Vector3(), radius: 8.5, dimension: "volume", normalAxis: 1, clip,
    })[0].length;
    const large = coordinates({
      center: new Vector3(), radius: 127.5, dimension: "volume", normalAxis: 1, clip,
    })[0].length;

    expect(large).toBe(small);
    expect(large).toBeLessThanOrEqual(96 * 3 * 2);
  });
});
