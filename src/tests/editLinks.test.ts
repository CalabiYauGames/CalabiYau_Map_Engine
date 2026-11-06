import {
  BufferAttribute,
  LineBasicMaterial,
  LineDashedMaterial,
  LineSegments,
  Material,
  Points,
  PointsMaterial,
  Scene,
} from "three";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { EditGizmos, orderedLinkSegments, type PairLinkSegment } from "../scene/edit/EditGizmos";

beforeAll(() => {
  // Region labels share the gizmo scene and tolerate a missing 2D context.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
});

function objectNamed<T>(scene: Scene, name: string): T {
  const object = scene.getObjectByName(name);
  expect(object, `${name} should be part of the edit gizmo`).toBeDefined();
  return object as T;
}

function pairLines(scene: Scene): LineSegments[] {
  return [0, 1, 2].map((index) => objectNamed<LineSegments>(scene, `edit-link-pairs-${index}`));
}

function populatedPairLine(scene: Scene): LineSegments {
  const lines = pairLines(scene).filter((line) => line.visible);
  expect(lines).toHaveLength(1);
  return lines[0];
}

function rgb(attribute: BufferAttribute, index: number): number[] {
  return [attribute.getX(index), attribute.getY(index), attribute.getZ(index)];
}

describe("edit link visualization", () => {
  it("turns ordered group nodes into adjacent segments", () => {
    expect(orderedLinkSegments([
      [0, 0, 0],
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ])).toEqual([
      0, 0, 0, 1, 2, 3,
      1, 2, 3, 4, 5, 6,
      4, 5, 6, 7, 8, 9,
    ]);
  });

  it("uses stable dashed styles, same-colour segments, and directional endpoints", () => {
    const scene = new Scene();
    const gizmos = new EditGizmos(scene);
    const pairs: PairLinkSegment[] = [
      { key: 101, main: [0, 1, 2], child: [8, 3, 4] },
      { key: 202, main: [2, 5, 7], child: [12, 6, 9] },
    ];
    gizmos.setLinks(pairs, []);

    const links = pairLines(scene).filter((line) => line.visible);
    const mains = objectNamed<Points>(scene, "edit-link-pair-mains");
    const children = objectNamed<Points>(scene, "edit-link-pair-children");
    expect(links).toHaveLength(2);
    expect(links.every((line) => line.material instanceof LineDashedMaterial)).toBe(true);
    expect(new Set(links.map((line) => (line.material as LineDashedMaterial).dashSize)).size).toBe(2);
    const segmentColors: number[][] = [];
    const segmentLengths: number[] = [];
    for (const line of links) {
      const colors = line.geometry.getAttribute("color") as BufferAttribute;
      const distances = line.geometry.getAttribute("lineDistance") as BufferAttribute;
      expect(colors.count).toBe(2);
      expect(rgb(colors, 0)).toEqual(rgb(colors, 1));
      expect(distances.getX(0)).toBe(0);
      segmentColors.push(rgb(colors, 0));
      segmentLengths.push(distances.getX(1));
    }
    expect(segmentColors[0]).not.toEqual(segmentColors[1]);
    const expectedLengths = [
      Math.hypot(8, 2, 2),
      Math.hypot(10, 1, 2),
    ].sort((a, b) => a - b);
    segmentLengths.sort((a, b) => a - b).forEach((length, index) => {
      expect(length).toBeCloseTo(expectedLengths[index]);
    });
    expect(mains.geometry.getAttribute("position").count).toBe(2);
    expect(children.geometry.getAttribute("position").count).toBe(2);
    expect((mains.material as PointsMaterial).size)
      .toBeGreaterThan((children.material as PointsMaterial).size);

    gizmos.dispose();
  });

  it("keeps a pair's colour, pattern, and phase stable when another pair disappears", () => {
    const scene = new Scene();
    const gizmos = new EditGizmos(scene);
    const first = { key: 18, main: [0, 0, 0], child: [1, 1, 1] } as const;
    const stable = { key: 20, main: [3, 3, 3], child: [7, 7, 7] } as const;
    gizmos.setLinks([first, stable], []);

    const before = populatedPairLine(scene);
    const oldGeometry = before.geometry;
    const dispose = vi.spyOn(oldGeometry, "dispose");
    const colors = before.geometry.getAttribute("color") as BufferAttribute;
    const stableBefore = rgb(colors, 2);
    const patternBefore = before.name;

    gizmos.setLinks([stable], []);
    const after = populatedPairLine(scene);
    const colorsAfter = after.geometry.getAttribute("color") as BufferAttribute;
    const distancesAfter = after.geometry.getAttribute("lineDistance") as BufferAttribute;
    expect(dispose).toHaveBeenCalledOnce();
    expect(after.name).toBe(patternBefore);
    expect(after.geometry).not.toBe(oldGeometry);
    expect(rgb(colorsAfter, 0)).toEqual(stableBefore);
    expect(distancesAfter.getX(0)).toBe(0);
    expect(distancesAfter.getX(1)).toBeCloseTo(Math.hypot(4, 4, 4));
    gizmos.dispose();
  });

  it("keeps rooted groups blue, draws ownerless paths red, and clears every link", () => {
    const scene = new Scene();
    const gizmos = new EditGizmos(scene);
    const groupSegments = orderedLinkSegments([[4, 1, 0], [7, 1, 0], [9, 2, 0]]);
    const orphanSegments = orderedLinkSegments([[12, 3, 0], [14, 4, 0]]);
    gizmos.setLinks(
      [{ key: 10, main: [0, 0, 0], child: [2, 2, 2] }],
      groupSegments,
      orphanSegments,
    );

    const groups = objectNamed<LineSegments>(scene, "edit-link-groups");
    const orphans = objectNamed<LineSegments>(scene, "edit-link-orphans");
    const mains = objectNamed<Points>(scene, "edit-link-pair-mains");
    const children = objectNamed<Points>(scene, "edit-link-pair-children");
    expect(groups.material).toBeInstanceOf(LineBasicMaterial);
    expect(groups.material).not.toBeInstanceOf(LineDashedMaterial);
    expect(groups.visible).toBe(true);
    expect(Array.from((groups.geometry.getAttribute("position") as BufferAttribute).array)).toEqual(groupSegments);
    expect((groups.material as LineBasicMaterial).color.getHex()).toBe(0x7fd1ff);
    expect(orphans.visible).toBe(true);
    expect(Array.from((orphans.geometry.getAttribute("position") as BufferAttribute).array)).toEqual(orphanSegments);
    expect((orphans.material as LineBasicMaterial).color.getHex()).toBe(0xff5f5f);

    gizmos.setLinks([], []);
    expect(pairLines(scene).every((line) => !line.visible)).toBe(true);
    expect(groups.visible).toBe(false);
    expect(orphans.visible).toBe(false);
    expect(mains.visible).toBe(false);
    expect(children.visible).toBe(false);
    gizmos.dispose();
  });

  it("disposes every link geometry and material with the gizmo", () => {
    const scene = new Scene();
    const gizmos = new EditGizmos(scene);
    gizmos.setLinks(
      [{ key: 77, main: [0, 0, 0], child: [5, 2, 1] }],
      [1, 0, 0, 3, 0, 0],
    );
    const objects = [
      ...pairLines(scene),
      objectNamed<LineSegments>(scene, "edit-link-groups"),
      objectNamed<LineSegments>(scene, "edit-link-orphans"),
      objectNamed<Points>(scene, "edit-link-pair-mains"),
      objectNamed<Points>(scene, "edit-link-pair-children"),
    ];
    const geometryDisposals = objects.map((object) => vi.spyOn(object.geometry, "dispose"));
    const materialDisposals = objects.map((object) => vi.spyOn(object.material as Material, "dispose"));

    gizmos.dispose();

    for (const dispose of [...geometryDisposals, ...materialDisposals]) {
      expect(dispose).toHaveBeenCalledOnce();
    }
  });

  it("hides every link line and endpoint behind one switch without losing them", () => {
    const scene = new Scene();
    const gizmos = new EditGizmos(scene);
    gizmos.setLinks(
      [{ key: 10, main: [0, 0, 0], child: [2, 2, 2] }],
      orderedLinkSegments([[4, 1, 0], [7, 1, 0]]),
      orderedLinkSegments([[12, 3, 0], [14, 4, 0]]),
    );
    const root = objectNamed<LineSegments>(scene, "edit-links");
    const linkNames = [
      "edit-link-pairs-0", "edit-link-pairs-1", "edit-link-pairs-2",
      "edit-link-groups", "edit-link-orphans", "edit-link-pair-mains", "edit-link-pair-children",
    ];
    for (const name of linkNames) expect(root.getObjectByName(name)).toBeDefined();

    gizmos.setLinksVisible(false);
    expect(gizmos.linksVisible).toBe(false);
    expect(root.visible).toBe(false);
    // Links edited while hidden are kept, and come back with the switch.
    gizmos.setLinks([{ key: 11, main: [1, 0, 0], child: [3, 0, 0] }], []);
    expect(root.visible).toBe(false);
    gizmos.setLinksVisible(true);
    expect(root.visible).toBe(true);
    expect(objectNamed<Points>(scene, "edit-link-pair-mains").visible).toBe(true);
    gizmos.dispose();
  });
});
