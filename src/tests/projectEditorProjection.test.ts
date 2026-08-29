// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { EditorActor } from "../editor/actors";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { planPreparedPrefabPlacement, preparePrefabPlacement } from "../editor/prefabPlacement";
import {
  appendProjectPrefabInstanceProjection,
  authoringSelectionForHit,
  projectedEditorIdsForPrefabObject,
  projectedSelectionOwnerId,
  reconcileProjectPrefabInstanceProjection,
  reconcileProjectPrefabProjection,
} from "../project/editorProjection";
import { ProjectModel, type NativeBaselineDescriptor, type NewActorRecord } from "../project/model";

const BASELINE: NativeBaselineDescriptor = {
  source: "generated",
  path: "native/base.data",
  profileId: "native-v7-default",
  profileRevision: 1,
  gameBuildId: "projection-test",
  dataFileVersion: 7,
  baseGameMode: 13,
  baseMapSize: 128,
  byteLength: 64,
  sha256: "00".repeat(32),
  writerBuildId: "writer-test",
  parserBuildId: "parser-test",
  sourceActorCount: 2,
  sourceAnchorDigest: "11".repeat(32),
};

function actor(id: number, cell: [number, number, number]): EditorActor {
  return {
    id,
    itemId: 1,
    actorId: 0,
    transform: { mode: 1, cell, rotationIndex: 0 },
    color: null,
    params: [],
  };
}

describe("Project to Editor projection adapter", () => {
  it("reconciles only the affected Prefab owner and keeps stable ids and whole-instance selection", () => {
    const sourceActors = [actor(0, [0, 0, 0]), actor(1, [0, 1, 0])];
    const editor = new EditorModel(encodeOverlay(sourceActors).buffer, { x: 128, y: 128, z: 128 });
    let generatedId = 0;
    const project = ProjectModel.create({
      id: "project-owner-reconcile",
      name: "Owner reconcile",
      settings: {
        mapName: "Owner reconcile",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: BASELINE,
      actors: sourceActors.map((value, nativeId) => ({
        id: `owner-source-${nativeId + 1}`,
        nativeId,
        itemId: value.itemId,
        actorId: value.actorId,
        transform: value.transform,
        color: value.color,
        params: value.params,
      })),
    }, { idFactory: () => `owner-generated-${++generatedId}` });
    project.commands.createSceneObject({
      id: "owner-object",
      name: "Owner object",
      memberActorIds: ["owner-source-1", "owner-source-2"],
    });
    const created = project.commands.createPrefabDefinitionFromObject("owner-object", {
      id: "owner-definition",
    });
    project.commands.createPrefabInstance(created.definitionId, { id: "owner-instance-a" });
    project.commands.createPrefabInstance(created.definitionId, {
      id: "owner-instance-b",
      transform: { translation: [400, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    });
    reconcileProjectPrefabProjection(project, editor);
    editor.drainDelta();

    const definition = project.prefabDefinition(created.definitionId)!;
    const [firstTemplateActor] = definition.objectTemplate.actors;
    const firstStableKey = `prefab:owner-instance-a:${firstTemplateActor.id}`;
    const firstId = editor.projectedActorId(firstStableKey)!;
    const instanceBIds = editor.projectedActorIds("owner-instance-b");
    const instanceBActors = instanceBIds.map((id) => editor.actor(id));
    editor.select(editor.projectedActorIds("owner-instance-a"));
    editor.drainDelta();

    const addedId = "owner-new-template-actor";
    project.commands.updatePrefabDefinition(created.definitionId, {
      ...definition.objectTemplate,
      memberActorIds: [firstTemplateActor.id, addedId],
      actors: [
        {
          ...firstTemplateActor,
          transform: { mode: 1, cell: [5, 5, 0], rotationIndex: 1 },
        },
        {
          ...firstTemplateActor,
          id: addedId,
          actorId: 0,
          transform: { mode: 1, cell: [6, 5, 0], rotationIndex: 0 },
        },
      ],
      links: [],
      objects: definition.objectTemplate.objects?.map((object) => ({
        ...object,
        memberActorIds: object.memberActorIds.filter((id) => id === firstTemplateActor.id),
      })).filter((object) => object.memberActorIds.length > 0),
    });

    expect(reconcileProjectPrefabInstanceProjection(project, editor, "owner-instance-a")).toBe(true);
    const nextAIds = editor.projectedActorIds("owner-instance-a");
    expect(editor.projectedActorId(firstStableKey)).toBe(firstId);
    expect(editor.projectedActorId(`prefab:owner-instance-a:${addedId}`)).not.toBeNull();
    expect(editor.selection).toEqual(nextAIds);
    expect(editor.projectedActorIds("owner-instance-b")).toEqual(instanceBIds);
    instanceBIds.forEach((id, index) => expect(editor.actor(id)).toBe(instanceBActors[index]));
    const delta = editor.drainDelta();
    expect(delta?.actors.every((change) => !instanceBIds.includes(change.id))).toBe(true);
  });

  it("appends one new Prefab owner without rebuilding existing projection or persistent history", () => {
    const sourceActors = [actor(0, [0, 0, 0]), actor(1, [0, 1, 0])];
    const { buffer } = encodeOverlay(sourceActors);
    const editor = new EditorModel(buffer, { x: 128, y: 128, z: 128 });
    let generatedId = 0;
    const project = ProjectModel.create({
      id: "project-incremental-projection",
      name: "Incremental projection",
      settings: {
        mapName: "Incremental projection",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: BASELINE,
      actors: sourceActors.map((value, nativeId) => ({
        id: `incremental-actor-${nativeId + 1}`,
        nativeId,
        itemId: value.itemId,
        actorId: value.actorId,
        transform: value.transform,
        color: value.color,
        params: value.params,
      })),
    }, { idFactory: () => `incremental-template-${++generatedId}` });
    project.commands.createSceneObject({
      id: "incremental-object",
      name: "Incremental object",
      memberActorIds: ["incremental-actor-1", "incremental-actor-2"],
    });
    const definition = project.commands.createPrefabDefinitionFromObject("incremental-object", {
      id: "incremental-definition",
    });
    project.commands.createPrefabInstance(definition.definitionId, {
      id: "incremental-instance-1",
      transform: {
        translation: [100, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
    });

    expect(reconcileProjectPrefabProjection(project, editor)).toBe(true);
    const firstIds = editor.projectedActorIds("incremental-instance-1");
    const firstActors = firstIds.map((id) => editor.actor(id));
    const persistentState = {
      contentRevision: editor.contentRevision,
      historyBytes: editor.historyBytes,
      historyCursor: editor.historyCursor,
      historyStateToken: editor.historyStateToken,
      persistentRevisionSequence: editor.persistentRevisionSequence,
      canUndo: editor.canUndo,
      canRedo: editor.canRedo,
    };

    project.commands.createPrefabInstance(definition.definitionId, {
      id: "incremental-instance-2",
      transform: {
        translation: [300, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
    });
    expect(appendProjectPrefabInstanceProjection(project, editor, "incremental-instance-2")).toBe(true);

    const secondIds = editor.projectedActorIds("incremental-instance-2");
    expect(secondIds).toHaveLength(2);
    expect(editor.projectedActorIds()).toEqual([...firstIds, ...secondIds]);
    firstIds.forEach((id, index) => expect(editor.actor(id)).toBe(firstActors[index]));
    expect(secondIds.map((id) => editor.actor(id)?.transform)).toEqual([
      { mode: 1, cell: [3, 0, 0], rotationIndex: 0 },
      { mode: 1, cell: [3, 1, 0], rotationIndex: 0 },
    ]);
    expect({
      contentRevision: editor.contentRevision,
      historyBytes: editor.historyBytes,
      historyCursor: editor.historyCursor,
      historyStateToken: editor.historyStateToken,
      persistentRevisionSequence: editor.persistentRevisionSequence,
      canUndo: editor.canUndo,
      canRedo: editor.canRedo,
    }).toEqual(persistentState);

    expect(reconcileProjectPrefabProjection(project, editor)).toBe(false);
    expect(editor.projectedActorIds("incremental-instance-1")).toEqual(firstIds);
    expect(editor.projectedActorIds("incremental-instance-2")).toEqual(secondIds);
    firstIds.forEach((id, index) => expect(editor.actor(id)).toBe(firstActors[index]));
    expect({
      contentRevision: editor.contentRevision,
      historyBytes: editor.historyBytes,
      historyCursor: editor.historyCursor,
      historyStateToken: editor.historyStateToken,
      persistentRevisionSequence: editor.persistentRevisionSequence,
      canUndo: editor.canUndo,
      canRedo: editor.canRedo,
    }).toEqual(persistentState);
  });

  it("projects a committed placement plan exactly without resolving the new Prefab instance again", () => {
    const sourceActors: NewActorRecord[] = [
      {
        id: "fast-grid-main",
        nativeId: 0,
        itemId: 1,
        actorId: 101,
        transform: { mode: 1, cell: [30, 30, 1], rotationIndex: 2 },
        color: [10, 20, 30],
        params: [11],
      },
      {
        id: "fast-free-pair-child",
        nativeId: 1,
        itemId: 7,
        actorId: 102,
        transform: {
          mode: 2,
          location: [3150, 3050, 100],
          scale: [1.25, 2.5, 0.75],
          rotation: [10, 20, 30],
        },
        color: null,
        params: [22, 23],
      },
      {
        id: "fast-integer-group-main",
        nativeId: 2,
        itemId: 63,
        actorId: 103,
        transform: { mode: 3, location: [3050, 3150, 100], scale: [2, 3, 4] },
        color: [40, 50, 60],
        params: [33],
        capabilities: {
          translate: true,
          rotateAxes: [false, true, false],
          scale: true,
        },
      },
      {
        id: "fast-grid-group-child",
        nativeId: 3,
        itemId: 1,
        actorId: 104,
        transform: { mode: 1, cell: [29, 30, 2], rotationIndex: 1 },
        color: null,
        params: [44],
      },
      {
        id: "fast-free-group-child",
        nativeId: 4,
        itemId: 7,
        actorId: 105,
        transform: {
          mode: 2,
          location: [3050, 2950, 200],
          scale: [0.5, 1.5, 2.5],
          rotation: [5, 15, 25],
        },
        color: [70, 80, 90],
        params: [55, 56],
      },
    ];
    const editor = new EditorModel(encodeOverlay([]).buffer, { x: 128, y: 128, z: 128 });
    let generatedId = 0;
    const project = ProjectModel.create({
      id: "project-placement-fast-projection",
      name: "Placement fast projection",
      settings: {
        mapName: "Placement fast projection",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: { ...BASELINE, sourceActorCount: sourceActors.length },
      actors: sourceActors,
      links: [
        {
          kind: "pair",
          mainActorId: "fast-grid-main",
          childActorIds: ["fast-free-pair-child"],
        },
        {
          kind: "group",
          mainActorId: "fast-integer-group-main",
          childActorIds: ["fast-grid-group-child", "fast-free-group-child"],
        },
      ],
    }, { idFactory: () => `fast-template-${++generatedId}` });
    project.commands.createSceneObject({
      id: "fast-object",
      name: "Fast object",
      memberActorIds: sourceActors.map((value) => value.id as string),
      origin: [3050, 3050, 100],
    });
    const definition = project.commands.createPrefabDefinitionFromObject("fast-object", {
      id: "fast-definition",
    });
    const prepared = preparePrefabPlacement(project, {
      definitionId: definition.definitionId,
      yawQuarterTurns: 1,
    });
    const plan = planPreparedPrefabPlacement(project, editor, prepared, [12, 40, 4]);
    expect(plan.valid).toBe(true);
    expect(plan.transform.rotation).toEqual([0, 90, 0]);
    expect(plan.ghostTranslation.some((value) => value !== 0)).toBe(true);
    expect(plan.ghostActors.map((value) => value.transform.mode)).toEqual(expect.arrayContaining([1, 2, 3]));
    expect(plan.templateLinks.map((link) => link.kind)).toEqual(["pair", "group"]);

    const instanceId = "fast-instance";
    project.commands.createPrefabInstance(definition.definitionId, {
      id: instanceId,
      transform: plan.transform,
    });
    const expected = project.resolvePrefabInstance(instanceId);
    const resolveSpy = vi.spyOn(project, "resolvePrefabInstance");
    const appended = appendProjectPrefabInstanceProjection(project, editor, instanceId, plan);
    const resolveCalls = resolveSpy.mock.calls.length;
    resolveSpy.mockRestore();

    expect(appended).toBe(true);
    expect(resolveCalls).toBe(0);
    const projectedIds = editor.projectedActorIds(instanceId);
    expect(projectedIds).toHaveLength(expected.actors.length);
    expect(projectedIds.map((id) => {
      const projected = editor.actor(id)!;
      return {
        id: editor.projectedStableKey(id),
        ownerId: editor.projectedOwnerId(id),
        itemId: projected.itemId,
        actorId: projected.actorId,
        transform: projected.transform,
        color: projected.color,
        params: projected.params,
      };
    })).toEqual(expected.actors.map((value) => ({
      id: value.id,
      ownerId: instanceId,
      itemId: value.itemId,
      actorId: value.actorId,
      transform: value.transform,
      color: value.color,
      params: value.params,
    })));
    expect(editor.links.flatMap((link) => link.kind === "orphan" ? [] : [{
      kind: link.kind,
      mainActorId: editor.projectedStableKey(link.main),
      childActorIds: link.children.map((id) => editor.projectedStableKey(id)),
    }])).toEqual(expected.links);
  });

  it("renders ready Prefab instances as stable derived owners and preserves Object drill-in", () => {
    const sourceActors = [actor(0, [0, 0, 0]), actor(1, [0, 1, 0])];
    const { buffer } = encodeOverlay(sourceActors);
    const editor = new EditorModel(buffer, { x: 128, y: 128, z: 128 });
    let generatedId = 0;
    const project = ProjectModel.create({
      id: "project-1",
      name: "Projection",
      settings: {
        mapName: "Projection",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: BASELINE,
      actors: sourceActors.map((value, nativeId) => ({
        id: `actor-${nativeId + 1}`,
        nativeId,
        itemId: value.itemId,
        actorId: value.actorId,
        transform: value.transform,
        color: value.color,
        params: value.params,
      })),
    }, { idFactory: () => `template-${++generatedId}` });
    project.commands.createSceneObject({
      id: "object-1",
      name: "Object 1",
      memberActorIds: ["actor-1", "actor-2"],
    });
    const definition = project.commands.createPrefabDefinitionFromObject("object-1", {
      id: "definition-1",
    });
    project.commands.createPrefabInstance(definition.definitionId, {
      id: "instance-1",
      transform: {
        translation: [100, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
      },
    });

    const persistentSequence = editor.persistentRevisionSequence;
    expect(reconcileProjectPrefabProjection(project, editor)).toBe(true);
    const projectedIds = editor.projectedActorIds("instance-1");
    expect(projectedIds).toHaveLength(2);
    expect(projectedIds.map((id) => editor.projectedStableKey(id))).toEqual(
      Object.values(definition.templateActorIdMap).map((id) => `prefab:instance-1:${id}`),
    );
    const templateActorIds = Object.values(definition.templateActorIdMap);
    expect(projectedEditorIdsForPrefabObject(editor, "instance-1", [templateActorIds[1]])).toEqual([projectedIds[1]]);
    expect(projectedEditorIdsForPrefabObject(editor, "instance-1", ["missing-template-actor"])).toEqual([]);
    editor.select([projectedIds[1]]);
    expect(projectedSelectionOwnerId(editor)).toBe("instance-1");
    expect(projectedSelectionOwnerId(editor, [projectedIds[0], 0])).toBeNull();
    editor.clearSelection();
    expect(projectedSelectionOwnerId(editor)).toBeNull();
    expect(projectedIds.map((id) => editor.actor(id)?.transform)).toEqual([
      { mode: 1, cell: [1, 0, 0], rotationIndex: 0 },
      { mode: 1, cell: [1, 1, 0], rotationIndex: 0 },
    ]);
    expect(editor.savedActors().map((value) => value.id)).toEqual([0, 1]);
    expect(editor.persistentRevisionSequence).toBe(persistentSequence);

    const projection = new Map([[0, "actor-1"], [1, "actor-2"]]);
    expect(authoringSelectionForHit(project, editor, projection, 0)).toEqual([0, 1]);
    expect(authoringSelectionForHit(project, editor, projection, 0, { drillIntoObject: true })).toEqual([0]);
    expect(authoringSelectionForHit(project, editor, projection, projectedIds[0])).toEqual(projectedIds);

    project.commands.setPrefabInstanceTransform("instance-1", {
      translation: [200, 0, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
    });
    expect(reconcileProjectPrefabProjection(project, editor)).toBe(true);
    expect(editor.projectedActorIds("instance-1")).toEqual(projectedIds);
    expect(projectedIds.map((id) => editor.actor(id)?.transform)).toEqual([
      { mode: 1, cell: [2, 0, 0], rotationIndex: 0 },
      { mode: 1, cell: [2, 1, 0], rotationIndex: 0 },
    ]);
    expect(editor.persistentRevisionSequence).toBe(persistentSequence);

    // Definition replacement deliberately allocates fresh template actor keys.
    // The viewport ids therefore change, but the selected authoring owner must
    // remain selected across propagation rather than disappearing silently.
    editor.select(projectedIds);
    project.commands.editSceneObjectActor("object-1", "actor-2", { params: [99] });
    project.commands.updatePrefabDefinitionFromObject("definition-1", "object-1");
    const updatedTemplateActorIds = project.prefabDefinition("definition-1")!.objectTemplate.memberActorIds;
    expect(reconcileProjectPrefabProjection(project, editor)).toBe(true);
    const propagatedIds = editor.projectedActorIds("instance-1");
    expect(propagatedIds).toHaveLength(2);
    expect(propagatedIds).not.toEqual(projectedIds);
    expect(propagatedIds.map((id) => editor.projectedStableKey(id))).toEqual(
      updatedTemplateActorIds.map((id) => `prefab:instance-1:${id}`),
    );
    expect(editor.selection).toEqual(propagatedIds);
    expect(editor.persistentRevisionSequence).toBe(persistentSequence);
  });

  it("keeps actors visible when legal Project links are too permissive for the flat Editor view", () => {
    const sourceActors = [actor(0, [0, 0, 0]), actor(1, [1, 0, 0]), actor(2, [2, 0, 0])];
    const { buffer } = encodeOverlay(sourceActors);
    const editor = new EditorModel(buffer, { x: 128, y: 128, z: 128 });
    let generatedId = 0;
    const project = ProjectModel.create({
      id: "project-links",
      name: "Projection links",
      settings: {
        mapName: "Projection links",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: { ...BASELINE, sourceActorCount: 3 },
      actors: sourceActors.map((value, nativeId) => ({
        id: `actor-${nativeId + 1}`,
        nativeId,
        itemId: value.itemId,
        actorId: value.actorId,
        transform: value.transform,
        color: value.color,
        params: value.params,
      })),
      links: [
        { kind: "group", mainActorId: "actor-1", childActorIds: ["actor-2"] },
        { kind: "group", mainActorId: "actor-1", childActorIds: ["actor-3"] },
        { kind: "group", mainActorId: "actor-1", childActorIds: [] },
      ],
    }, { idFactory: () => `template-link-${++generatedId}` });
    project.commands.createSceneObject({
      id: "object-links",
      name: "Linked",
      memberActorIds: ["actor-1", "actor-2", "actor-3"],
    });
    const definition = project.commands.createPrefabDefinitionFromObject("object-links", {
      id: "definition-links",
    });
    project.commands.createPrefabInstance(definition.definitionId, { id: "instance-links" });

    expect(() => reconcileProjectPrefabProjection(project, editor)).not.toThrow();
    const projectedIds = editor.projectedActorIds("instance-links");
    expect(projectedIds).toHaveLength(3);
    expect(editor.links).toEqual([{
      kind: "group",
      main: projectedIds[0],
      children: [projectedIds[1], projectedIds[2]],
    }]);
  });
});
