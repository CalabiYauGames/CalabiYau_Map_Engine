import { describe, expect, it } from "vitest";

import { itemBuildKind } from "../mcp/itemKind";

// Item ids and categories below are taken from generated/items-v1.json.
describe("itemBuildKind", () => {
  it("marks the plain cubes as voxels", () => {
    expect(itemBuildKind({ id: 1, category: "BaseAtom" })).toBe("voxel");
    expect(itemBuildKind({ id: 2, category: "BaseAtom" })).toBe("voxel");
    expect(itemBuildKind({ id: 11, category: "BaseAtom" })).toBe("voxel");
  });

  it("keeps architectural tiles that fill one cell as voxels", () => {
    expect(itemBuildKind({ id: 35, category: "DecorationPrefab" })).toBe("voxel");
    expect(itemBuildKind({ id: 46, category: "DecorationPrefab" })).toBe("voxel");
    expect(itemBuildKind({ id: 41, category: "DecorationPrefab" })).toBe("voxel");
    expect(itemBuildKind({ id: 60, category: "DecorationPrefab" })).toBe("voxel");
  });

  it("treats doors, windows, roofs, eaves and props as components", () => {
    expect(itemBuildKind({ id: 33, category: "DecorationPrefab" })).toBe("component");
    expect(itemBuildKind({ id: 40, category: "DecorationPrefab" })).toBe("component");
    expect(itemBuildKind({ id: 50, category: "DecorationPrefab" })).toBe("component");
    expect(itemBuildKind({ id: 31, category: "DecorationPrefab" })).toBe("component");
    expect(itemBuildKind({ id: 81, category: "DecorationPrefab" })).toBe("component");
    expect(itemBuildKind({ id: 74, category: "DecorationPrefab" })).toBe("component");
  });

  it("separates gameplay prefabs from buildable items", () => {
    expect(itemBuildKind({ id: 13, category: "FunctionPrefab" })).toBe("functional");
    expect(itemBuildKind({ id: 91, category: "ConnectPrefab" })).toBe("functional");
    expect(itemBuildKind({ id: 5, category: "BaseAtom" })).toBe("functional");
    expect(itemBuildKind({ id: 138, category: "BaseAtom" })).toBe("functional");
  });

  it("keeps geometry-shaped function prefabs out of the marker bucket", () => {
    expect(itemBuildKind({ id: 7, category: "FunctionPrefab" })).toBe("component");
    expect(itemBuildKind({ id: 88, category: "FunctionPrefab" })).toBe("component");
    expect(itemBuildKind({ id: 17, category: "FunctionPrefab" })).toBe("component");
  });

  it("treats a directional block as a component and unknown items as components", () => {
    expect(itemBuildKind({ id: 3, category: "BaseAtom" })).toBe("component");
    expect(itemBuildKind({ id: 4242, category: "Blocks" })).toBe("component");
  });
});
