// @vitest-environment node
import { describe, expect, it } from "vitest";
import { actorCell } from "../editor/actors";
import {
  createPrefabEditorDraft,
  layoutStandalonePrefabEditor,
  prefabEditorObjectIds,
  prefabEditorSelectionForHit,
  prefabEditorStructure,
  prefabTemplateFromEditorDraft,
} from "../project/prefabEditor";
import {
  ProjectDomainError,
  capabilitiesForTransform,
  type ActorRecord,
  type PrefabObjectTemplate,
} from "../project/model";

function actor(
  id: string,
  cell: [number, number, number],
  actorId: number,
): ActorRecord {
  const transform = { mode: 1 as const, cell, rotationIndex: 0 };
  return {
    id,
    itemId: 1,
    actorId,
    transform,
    color: null,
    params: [],
    capabilities: capabilitiesForTransform(transform),
  };
}

function transformedActor(
  id: string,
  transform: ActorRecord["transform"],
  actorId: number,
): ActorRecord {
  return {
    id,
    itemId: 1,
    actorId,
    transform,
    color: null,
    params: [],
    capabilities: capabilitiesForTransform(transform),
  };
}

function template(): PrefabObjectTemplate {
  return {
    name: "城门模板",
    memberActorIds: ["template-a", "template-b", "template-c"],
    origin: [150, 250, 50],
    actors: [
      actor("template-a", [1, 1, 0], 40),
      actor("template-b", [2, 1, 0], 41),
      actor("template-c", [3, 1, 0], 0),
    ],
    links: [{ kind: "group", mainActorId: "template-a", childActorIds: ["template-b"] }],
    objects: [{
      id: "template-object",
      name: "门体",
      memberActorIds: ["template-a", "template-b"],
    }],
    nestedDefinitionIds: [],
  };
}

function editorIdFor(
  draft: ReturnType<typeof createPrefabEditorDraft>,
  templateActorId: string,
): number {
  const entry = [...draft.templateActorIdByEditorId]
    .find(([, candidate]) => candidate === templateActorId);
  if (!entry) throw new Error(`missing editor id for ${templateActorId}`);
  return entry[0];
}

describe("Prefab standalone editor draft", () => {
  it("seeds a clean undo origin and allocates future linked Ord values above the template", () => {
    const draft = createPrefabEditorDraft(template(), { x: 128, y: 128, z: 128 });
    expect(draft.model.dirty).toBe(false);
    expect(draft.model.canUndo).toBe(false);
    expect(draft.model.historyCursor).toBe(0);

    const first = draft.model.place({ itemId: 2, cell: [10, 10, 0], rotationIndex: 0, color: null });
    const second = draft.model.place({ itemId: 2, cell: [11, 10, 0], rotationIndex: 0, color: null });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(draft.model.connect(first!, [second!])).toBe(true);
    expect(draft.model.actor(first!)?.actorId).toBe(42);
    expect(draft.model.actor(second!)?.actorId).toBe(43);

    expect(draft.model.dirty).toBe(true);
    while (draft.model.canUndo) draft.model.undo();
    expect(draft.model.dirty).toBe(false);
    expect(draft.model.savedActors()).toHaveLength(3);
  });

  it("preserves retained ids, origin and object identity while keeping new actors loose", () => {
    const source = template();
    const sourceSnapshot = structuredClone(source);
    const draft = createPrefabEditorDraft(source, { x: 128, y: 128, z: 128 });
    const a = editorIdFor(draft, "template-a");
    const b = editorIdFor(draft, "template-b");
    draft.model.move([a], [0, 2, 0]);
    draft.model.erase([b]);
    const added = draft.model.place({ itemId: 7, cell: [12, 12, 1], rotationIndex: 1, color: [10, 20, 30] });
    expect(added).not.toBeNull();

    let sequence = 0;
    const result = prefabTemplateFromEditorDraft(draft, () => `new-template-${++sequence}`);
    expect(result.name).toBe(source.name);
    expect(result.origin).toEqual(source.origin);
    expect(result.memberActorIds).toEqual(["template-a", "template-c", "new-template-1"]);
    expect(result.actors.map((value) => value.id)).toEqual([
      "template-a",
      "template-c",
      "new-template-1",
    ]);
    expect(result.actors[0].transform).toEqual({ mode: 1, cell: [1, 3, 0], rotationIndex: 0 });
    expect(result.objects).toEqual([{
      id: "template-object",
      name: "门体",
      memberActorIds: ["template-a"],
    }]);
    expect(result.objects?.flatMap((object) => object.memberActorIds)).not.toContain("new-template-1");
    expect(result.links).toEqual([]);
    expect(source).toEqual(sourceSnapshot);
  });

  it("projects live Object membership and loose draft Actors for the scene structure", () => {
    const draft = createPrefabEditorDraft(template(), { x: 128, y: 128, z: 128 });
    const a = editorIdFor(draft, "template-a");
    const b = editorIdFor(draft, "template-b");
    const c = editorIdFor(draft, "template-c");

    const initial = prefabEditorStructure(draft);
    expect(initial.actors.map((actor) => [actor.id, actor.editorId])).toEqual([
      ["template-a", a],
      ["template-b", b],
      ["template-c", c],
    ]);
    expect(initial.objects).toEqual([{
      id: "template-object",
      name: "门体",
      memberActorIds: ["template-a", "template-b"],
    }]);
    expect(prefabEditorObjectIds(draft, "template-object")).toEqual([a, b]);
    expect(prefabEditorSelectionForHit(draft, a)).toEqual([a, b]);
    expect(prefabEditorSelectionForHit(draft, a, { drillIntoObject: true })).toEqual([a]);
    expect(prefabEditorSelectionForHit(draft, c)).toEqual([c]);

    draft.model.erase([b]);
    const added = draft.model.place({ itemId: 7, cell: [12, 12, 1], rotationIndex: 0, color: null });
    expect(added).not.toBeNull();
    const edited = prefabEditorStructure(draft);
    expect(edited.objects[0].memberActorIds).toEqual(["template-a"]);
    expect(edited.actors.find((actor) => actor.editorId === added)).toMatchObject({
      id: `editor:${added}`,
      editorId: added,
    });
    expect(new Set(edited.objects.flatMap((object) => object.memberActorIds))).not.toContain(`editor:${added}`);

    draft.model.erase([a]);
    expect(prefabEditorStructure(draft).objects).toEqual([]);
  });

  it("centres an offset Prefab, expands only the required axes, and restores source coordinates", () => {
    const source: PrefabObjectTemplate = {
      name: "宽幅模板",
      memberActorIds: ["wide-a", "wide-b", "wide-c"],
      origin: [50_050, -19_950, 800],
      actors: [
        actor("wide-a", [500, -200, 8], 70),
        transformedActor("wide-b", {
          mode: 2,
          location: [80_050.25, 9_950.5, 2_000.75],
          scale: [1.5, 2, 0.75],
          rotation: [12, 34, 56],
        }, 71),
        transformedActor("wide-c", {
          mode: 3,
          location: [65_050, -4_950, 4_000],
          scale: [3, 4, 5],
        }, 72),
      ],
      links: [],
      objects: [],
      nestedDefinitionIds: [],
    };
    const layout = layoutStandalonePrefabEditor(source);
    expect(layout).toEqual({
      grid: { x: 333, y: 332, z: 128 },
      editorCellOffset: [-484, 216, -8],
    });

    const draft = createPrefabEditorDraft(source, layout.grid, {
      editorCellOffset: layout.editorCellOffset,
    });
    expect(draft.model.savedActors().map((value) => actorCell(value.transform))).toEqual([
      [16, 16, 0],
      [316, 315, 12],
      [166, 166, 32],
    ]);
    expect(prefabTemplateFromEditorDraft(draft, () => "unused")).toEqual(source);

    const added = draft.model.place({
      itemId: 7,
      cell: [20, 20, 1],
      rotationIndex: 0,
      color: null,
    });
    expect(added).not.toBeNull();
    const edited = prefabTemplateFromEditorDraft(draft, () => "wide-new");
    expect(edited.actors.find((value) => value.id === "wide-new")?.transform).toEqual({
      mode: 1,
      cell: [504, -196, 9],
      rotationIndex: 0,
    });
  });

  it("preserves repeated world-axis shrinkage when saving a standalone slope draft", () => {
    const source: PrefabObjectTemplate = {
      ...template(),
      memberActorIds: ["template-slope"],
      actors: [{
        ...transformedActor("template-slope", {
          mode: 2,
          location: [150, 250, 50],
          scale: [1, 0.0125, 0.0125],
          rotation: [0, 90, 0],
        }, 0),
        itemId: 7,
      }],
      links: [],
      objects: [],
    };
    const before = structuredClone(source);
    const draft = createPrefabEditorDraft(source, { x: 128, y: 128, z: 128 }, {
      editorCellOffset: [20, 20, 10],
    });
    const id = editorIdFor(draft, "template-slope");
    expect(draft.model.rescale([id], [1, 0.5, 1])).toBe(true);
    expect(draft.model.rescale([id], [1, 0.5, 1])).toBe(true);

    const result = prefabTemplateFromEditorDraft(draft, () => "unused");
    expect(result.actors[0].transform).toMatchObject({
      mode: 2, location: [150, 250, 50], rotation: [0, 90, 0],
    });
    const transform = result.actors[0].transform;
    if (transform.mode !== 2) throw new Error("slope changed persistence mode");
    transform.scale.forEach((value, axis) =>
      expect(value).toBeCloseTo([0.25, 0.0125, 0.0125][axis], 7));
    expect(draft.model.rescale([id], [1, 0, 1])).toBe(true);
    const collapsed = prefabTemplateFromEditorDraft(draft, () => "unused");
    expect(collapsed.actors[0].transform).toMatchObject({ scale: [0, expect.any(Number), expect.any(Number)] });
    const reopened = createPrefabEditorDraft(collapsed, { x: 128, y: 128, z: 128 }, {
      editorCellOffset: [20, 20, 10],
    });
    expect(reopened.model.rescale([editorIdFor(reopened, "template-slope")], [1, 1.25, 1])).toBe(true);
    const recovered = prefabTemplateFromEditorDraft(reopened, () => "unused");
    expect(recovered.actors[0].transform).toMatchObject({
      mode: 2, location: [150, 250, 50], scale: [0.25, expect.any(Number), expect.any(Number)], rotation: [0, 90, 0],
    });
    expect(source).toEqual(before);
  });

  it("rejects an empty Prefab instead of committing an invalid definition", () => {
    const draft = createPrefabEditorDraft(template(), { x: 128, y: 128, z: 128 });
    draft.model.erase(draft.model.savedActors().map((value) => value.id));
    expect(() => prefabTemplateFromEditorDraft(draft, () => "unused")).toThrowError(ProjectDomainError);
  });
});
