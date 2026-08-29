import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrefabDefinition, PrefabInstance, SceneObject } from "../project/model";
import { useWorkspaceStore } from "../state/workspaceStore";
import { CurrentMapStructure } from "../ui/workspace/CurrentMapStructure";
import { buildCurrentMapStructure } from "../ui/workspace/currentMapStructureModel";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  useWorkspaceStore.setState({ structureExpansion: {} });
  localStorage.clear();
});

const object: SceneObject = {
  id: "object-gate",
  name: "城门",
  memberActorIds: ["actor-a"],
  origin: [0, 0, 0],
  transform: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
};

const definition: PrefabDefinition = {
  id: "prefab-lamp",
  name: "路灯",
  contentRevision: 2,
  objectTemplate: {
    name: "路灯模板",
    memberActorIds: ["template-a", "template-b"],
    origin: [0, 0, 0],
    actors: [{
      id: "template-a",
      itemId: 12,
      actorId: 1,
      transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 },
      color: null,
      params: [],
      capabilities: { translate: true, rotateAxes: [false, true, false], scale: false },
    }, {
      id: "template-b",
      itemId: 99,
      actorId: 2,
      transform: { mode: 1, cell: [1, 0, 0], rotationIndex: 0 },
      color: null,
      params: [],
      capabilities: { translate: true, rotateAxes: [false, true, false], scale: false },
    }],
    links: [],
    objects: [{ id: "template-object", name: "灯柱", memberActorIds: ["template-a"] }],
    nestedDefinitionIds: [],
  },
};

const instance: PrefabInstance = {
  id: "instance-lamp",
  definitionId: definition.id,
  instanceTransform: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
  status: "ready",
};

function model(projectKey = "project-one") {
  return buildCurrentMapStructure({
    projectKey,
    mapName: "测试地图",
    actors: [
      { id: "actor-a", nativeId: 0, itemId: 12, actorId: 101 },
      { id: "actor-b", nativeId: 1, itemId: 12, actorId: 102 },
      { id: "actor-c", nativeId: 2, itemId: 99, actorId: 103 },
    ],
    sceneObjects: [object],
    prefabDefinitions: [definition],
    prefabInstances: [instance],
  }, new Map([[12, "城墙"], [99, "出生点"]]));
}

function mount(projectKey = "project-one"): HTMLElement {
  const holder = document.body.appendChild(document.createElement("div"));
  root = createRoot(holder);
  act(() => root?.render(createElement(CurrentMapStructure, {
    model: model(projectKey),
    busy: false,
    onOpenDialog: () => {},
  })));
  return holder;
}

describe("current map structure", () => {
  it("只将地图实体分为游离结构体、对象和预制件实例", () => {
    const structure = model();
    expect(structure.groups.map((group) => [group.label, group.detail])).toEqual([
      ["游离结构体", "2"],
      ["对象", "1"],
      ["预制件实例", "1"],
    ]);
    expect(structure.groups[0].children?.map((group) => group.label)).toEqual(["城墙", "出生点"]);
    expect(structure.groups[0].children?.map((group) => group.itemId)).toEqual([12, 99]);
    expect(structure.groups[0].children?.[0].children?.[0].detail).not.toContain("城门");
    const objectNode = structure.groups[1].children?.[0];
    const objectTypes = objectNode?.lazyChildren?.();
    expect(objectNode?.detail).toBe("1 结构");
    expect(objectTypes?.map((node) => [node.label, node.detail])).toEqual([["城墙", "1"]]);
    expect(objectTypes?.[0].children?.[0].selection).toEqual({ kind: "actor", id: "actor-a", editorId: 0 });
    expect(objectNode?.lazyChildren?.()).toBe(objectTypes);
    expect(objectNode?.selection).toEqual({ kind: "object", id: "object-gate" });
    const instanceNode = structure.groups[2].children?.[0];
    expect(instanceNode?.selection).toEqual({ kind: "prefab-instance", id: "instance-lamp" });
    expect(instanceNode?.detail).toBe("1 对象 · 2 结构");
    expect(instanceNode?.children?.map((node) => [node.label, node.detail])).toEqual([
      ["灯柱", "1 结构"],
      ["游离结构体", "1 结构"],
    ]);
    const instanceObject = instanceNode?.children?.[0];
    expect(instanceObject?.selection).toEqual({
      kind: "prefab-instance-object",
      instanceId: "instance-lamp",
      objectId: "template-object",
      name: "灯柱",
      memberActorIds: ["template-a"],
    });
    const instanceObjectTypes = instanceObject?.lazyChildren?.();
    expect(instanceObjectTypes?.map((node) => [node.label, node.itemId, node.detail])).toEqual([["城墙", 12, "1"]]);
    expect(instanceObjectTypes?.[0].children?.[0].selection).toBeUndefined();
    const instanceLooseTypes = instanceNode?.children?.[1].lazyChildren?.();
    expect(instanceNode?.children?.[1].kind).toBe("actor-collection");
    expect(instanceLooseTypes?.map((node) => [node.label, node.itemId, node.detail])).toEqual([["出生点", 99, "1"]]);
    expect(instanceLooseTypes?.[0].children?.[0].selection).toBeUndefined();
    expect(structure.groups.flatMap((group) => group.children ?? []).some((node) => node.key.startsWith("prefab-definition:"))).toBe(false);
  });

  it("persists folding per project and restores it on remount", () => {
    let holder = mount();
    const structures = [...holder.querySelectorAll<HTMLButtonElement>(".map-structure-row")]
      .find((button) => button.textContent?.includes("结构体"))!;
    expect(structures.getAttribute("aria-expanded")).toBe("true");
    act(() => structures.click());
    expect(useWorkspaceStore.getState().structureExpansion["project-one"]["group:structures"]).toBe(false);

    act(() => root?.unmount());
    root = null;
    document.body.replaceChildren();
    holder = mount();
    const restored = [...holder.querySelectorAll<HTMLButtonElement>(".map-structure-row")]
      .find((button) => button.textContent?.includes("结构体"))!;
    expect(restored.getAttribute("aria-expanded")).toBe("false");
    expect(holder.querySelector(".map-structure-item.is-actor-type")).toBeNull();
  });

  it("uses the baked item thumbnail for type groups when it is available", () => {
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(CurrentMapStructure, {
      model: model(),
      busy: false,
      icons: { urlById: new Map([[12, "/artifacts/icon-v1/12.png"]]) },
      onOpenDialog: () => {},
    })));

    const thumbnail = holder.querySelector<HTMLImageElement>('.map-structure-item.is-actor-type .map-structure-item-icon');
    expect(thumbnail?.getAttribute("src")).toBe("/artifacts/icon-v1/12.png");

    act(() => thumbnail?.dispatchEvent(new Event("error")));
    expect(holder.querySelector('.map-structure-item.is-actor-type .lucide-component')).not.toBeNull();
  });

  it("does not leak one project's folding state into another", () => {
    useWorkspaceStore.getState().setStructureExpanded("project-one", "group:objects", false);
    const holder = mount("project-two");
    const objects = [...holder.querySelectorAll<HTMLButtonElement>(".map-structure-row")]
      .find((button) => button.textContent?.includes("对象"))!;
    expect(objects.getAttribute("aria-expanded")).toBe("true");
  });

  it("promotes a selected object row into the shared scene selection", () => {
    const onSelect = vi.fn();
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(CurrentMapStructure, {
      model: model(),
      busy: false,
      onOpenDialog: () => {},
      selectedObjectIds: ["object-gate"],
      onSelect,
    })));

    const objectButton = holder.querySelector<HTMLButtonElement>('.map-structure-entity[aria-pressed="true"]');
    expect(objectButton?.textContent).toContain("城门");
    act(() => objectButton?.click());
    expect(onSelect).toHaveBeenCalledWith({ kind: "object", id: "object-gate" });
  });

  it("keeps negative standalone draft ids selectable without treating them as native ids", () => {
    const structure = buildCurrentMapStructure({
      projectKey: "ugcp:root::seat.ugcp",
      mapName: "坐垫+底座",
      actors: [{ id: "template-seat", editorId: -17, itemId: 12, actorId: 0 }],
      sceneObjects: [{ id: "object-seat", name: "坐垫", memberActorIds: ["template-seat"] }],
    });
    const actorNode = structure.groups[1].children?.[0].lazyChildren?.()[0].children?.[0];
    expect(actorNode?.selection).toEqual({ kind: "actor", id: "template-seat", editorId: -17 });
  });

  it("expands a selectable prefab instance to show its owned objects", () => {
    const onSelect = vi.fn();
    const holder = document.body.appendChild(document.createElement("div"));
    root = createRoot(holder);
    act(() => root?.render(createElement(CurrentMapStructure, {
      model: model(),
      busy: false,
      onOpenDialog: () => {},
      onSelect,
    })));

    const instanceGroup = [...holder.querySelectorAll<HTMLButtonElement>(".map-structure-row")]
      .find((button) => button.textContent?.includes("预制件实例"))!;
    act(() => instanceGroup.click());

    const disclosure = holder.querySelector<HTMLButtonElement>('[aria-label="展开路灯 · 实例 1"]');
    expect(disclosure).not.toBeNull();
    act(() => disclosure?.click());

    const instanceItem = holder.querySelector(".map-structure-item.is-prefab-instance") as HTMLElement;
    expect(instanceItem.textContent).toContain("灯柱1");
    expect(instanceItem.textContent).toContain("游离结构体1");
    expect(instanceItem.querySelectorAll(":scope > .map-structure-group > .map-structure-item.is-object")).toHaveLength(1);

    const entity = instanceItem.querySelector<HTMLButtonElement>(".map-structure-entity");
    act(() => entity?.click());
    expect(onSelect).toHaveBeenCalledWith({ kind: "prefab-instance", id: "instance-lamp" });

    const instanceObject = instanceItem.querySelector<HTMLElement>(":scope > .map-structure-group > .map-structure-item.is-object");
    const objectDisclosure = instanceObject?.querySelector<HTMLButtonElement>('[aria-label="展开灯柱"]');
    expect(objectDisclosure).not.toBeNull();
    act(() => objectDisclosure?.click());
    expect(instanceObject?.querySelector(":scope > .map-structure-group > .map-structure-item.is-actor-type")?.textContent)
      .toContain("城墙1");

    const objectEntity = instanceObject?.querySelector<HTMLButtonElement>(":scope > .map-structure-row--split > .map-structure-entity");
    act(() => objectEntity?.click());
    expect(onSelect).toHaveBeenCalledWith({
      kind: "prefab-instance-object",
      instanceId: "instance-lamp",
      objectId: "template-object",
      name: "灯柱",
      memberActorIds: ["template-a"],
    });

    act(() => root?.render(createElement(CurrentMapStructure, {
      model: model(),
      busy: false,
      onOpenDialog: () => {},
      selectedPrefabInstanceObjectKey: "instance-lamp:template-object",
      onSelect,
    })));
    const selectedObject = holder.querySelector<HTMLButtonElement>('.map-structure-item.is-object .map-structure-entity[aria-pressed="true"]');
    expect(selectedObject?.textContent).toContain("灯柱");
  });

  it("groups large object members by type and lazily pages their structures", () => {
    const actors = Array.from({ length: 401 }, (_, index) => ({
      id: `object-actor-${index}`,
      itemId: 1,
      actorId: index + 1,
    }));
    const structure = buildCurrentMapStructure({
      projectKey: "large-object",
      mapName: "大型对象",
      actors,
      sceneObjects: [{
        id: "object-large",
        name: "大型对象",
        memberActorIds: actors.map((actor) => actor.id),
        origin: [0, 0, 0],
        transform: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      }],
    });
    const objectNode = structure.groups[1].children?.[0];
    expect(objectNode?.children).toBeUndefined();
    expect(objectNode?.detail).toBe("401 结构");

    const types = objectNode?.lazyChildren?.();
    expect(objectNode?.lazyChildren?.()).toBe(types);
    expect(types?.[0].key).toBe("object:object-large:actor-type:1");
    expect(types?.[0].children?.map((page) => [page.label, page.detail])).toEqual([
      ["第 1 页", "1–200"],
      ["第 2 页", "201–400"],
      ["第 3 页", "401–401"],
    ]);
    const firstPage = types?.[0].children?.[0];
    const firstPageActors = firstPage?.lazyChildren?.();
    expect(firstPageActors).toHaveLength(200);
    expect(firstPage?.lazyChildren?.()).toBe(firstPageActors);
    expect(firstPageActors?.[0].selection).toEqual({ kind: "actor", id: "object-actor-0" });
  });

  it("isolates nested folding keys between objects and prefab instances", () => {
    const secondObject: SceneObject = {
      ...object,
      id: "object-gate-two",
      name: "城门二",
      memberActorIds: ["actor-b"],
    };
    const secondInstance: PrefabInstance = { ...instance, id: "instance-lamp-two" };
    const structure = buildCurrentMapStructure({
      projectKey: "scoped-keys",
      mapName: "作用域",
      actors: [
        { id: "actor-a", itemId: 12, actorId: 1 },
        { id: "actor-b", itemId: 12, actorId: 2 },
      ],
      sceneObjects: [object, secondObject],
      prefabDefinitions: [definition],
      prefabInstances: [instance, secondInstance],
    });

    const objectTypeKeys = structure.groups[1].children?.map((node) => node.lazyChildren?.()[0].key);
    expect(new Set(objectTypeKeys).size).toBe(2);
    const instanceTypeKeys = structure.groups[2].children?.map((node) => node.children?.[0].lazyChildren?.()[0].key);
    expect(new Set(instanceTypeKeys).size).toBe(2);
  });

  it("pages large Actor types and materializes only an expanded page's leaves", () => {
    const actors = Array.from({ length: 401 }, (_, index) => ({
      id: `actor-${index}`,
      itemId: 1,
      actorId: index + 1,
    }));
    const structure = buildCurrentMapStructure({ projectKey: "large", mapName: "大型地图", actors });
    const type = structure.groups[0].children?.[0];
    expect(type?.children).toHaveLength(3);
    expect(type?.children?.map((page) => [page.label, page.detail])).toEqual([
      ["第 1 页", "1–200"],
      ["第 2 页", "201–400"],
      ["第 3 页", "401–401"],
    ]);
    expect(type?.children?.[0].children).toBeUndefined();
    expect(type?.children?.[0].lazyChildren?.()).toHaveLength(200);
  });
});
