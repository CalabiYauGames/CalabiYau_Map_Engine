// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EditorTransform } from "../editor/actors";
import {
  ProjectDomainError,
  ProjectModel,
  type IdFactory,
  type NativeBaselineDescriptor,
  type NewActorRecord,
  type PrefabObjectTemplate,
  type ProjectDomainErrorCode,
  type ProjectSettings,
} from "../project/model";

const SETTINGS: ProjectSettings = {
  mapName: "Domain test",
  gameMode: 13,
  mapSize: 128,
  skyLevelNameIndex: 0,
  groundNameIndex: 0,
};

const BASELINE: NativeBaselineDescriptor = {
  source: "generated",
  path: "native/base.data",
  profileId: "native-v7-default",
  profileRevision: 1,
  gameBuildId: "test-build",
  dataFileVersion: 7,
  baseGameMode: 13,
  baseMapSize: 128,
  byteLength: 64,
  sha256: "00".repeat(32),
  writerBuildId: "writer-test",
  parserBuildId: "parser-test",
  sourceActorCount: 0,
  sourceAnchorDigest: "11".repeat(32),
};

function ids(prefix = "generated"): IdFactory {
  let next = 0;
  return () => `${prefix}-${++next}`;
}

function compact(cell: [number, number, number], params: readonly number[] = []): EditorTransform {
  return { mode: 1, cell, rotationIndex: 0 };
}

function free(location: [number, number, number], params: readonly number[] = []): EditorTransform {
  void params;
  return { mode: 2, location, scale: [1, 1, 1], rotation: [0, 0, 0] };
}

function actor(id: string, transform: EditorTransform, params: readonly number[] = []): NewActorRecord {
  return {
    id,
    nativeId: Number(id.replace(/\D/g, "")) || undefined,
    itemId: 1,
    actorId: 100 + (Number(id.replace(/\D/g, "")) || 0),
    transform,
    color: [255, 255, 255],
    params,
  };
}

function project(
  actors: readonly NewActorRecord[] = [],
  options: { readonly idFactory?: IdFactory; readonly links?: Parameters<typeof ProjectModel.create>[0]["links"] } = {},
): ProjectModel {
  return ProjectModel.create({
    id: "project-1",
    name: "Project domain",
    settings: SETTINGS,
    nativeBaseline: BASELINE,
    actors,
    links: options.links,
  }, { idFactory: options.idFactory ?? ids() });
}

function expectCode(action: () => unknown, code: ProjectDomainErrorCode): ProjectDomainError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ProjectDomainError);
    expect((error as ProjectDomainError).code).toBe(code);
    return error as ProjectDomainError;
  }
  throw new Error(`expected ${code}`);
}

describe("ProjectModel identity and immutable boundaries", () => {
  it("shares immutable reads and history without copying unchanged Actors", () => {
    const model = project([actor("actor-a", compact([0, 0, 0])), actor("actor-b", compact([1, 0, 0]))]);
    const captured = model.captureSnapshot();
    expect(model.actors).toBe(captured.snapshot.actors);
    expect(model.toSnapshot()).toBe(captured.snapshot);
    const objectId = model.commands.createSceneObject({ name: "One", memberActorIds: ["actor-a"] });
    expect(model.actors).toBe(captured.snapshot.actors);
    expect(model.actor("actor-a")).toBe(captured.snapshot.actors[0]);
    const plan = model.planSceneObjectTransform(objectId, { kind: "translate", delta: [100, 0, 0] });
    if (!plan.ok) throw new Error("expected supported movement");
    model.commands.applySceneObjectTransform(plan);
    expect(model.actor("actor-b")).toBe(captured.snapshot.actors[1]);
    expect(captured.snapshot.actors[0].transform).toEqual(compact([0, 0, 0]));
    expect(Object.isFrozen(model.toSnapshot().actors)).toBe(true);
    expect(model.commands.undo()).toBe(true);
    expect(model.actors).toBe(captured.snapshot.actors);
    expect(model.commands.redo()).toBe(true);
    expect(model.actor("actor-b")).toBe(captured.snapshot.actors[1]);
  });

  it("does not retain failed drafts or turn no-op changes into history", () => {
    const model = project([actor("actor-a", compact([0, 0, 0]))]);
    const before = model.toSnapshot();
    expect(model.commands.updateProjectSettings({ mapSize: SETTINGS.mapSize })).toBe(false);
    expect(model.toSnapshot()).toBe(before);
    expect(() => model.commands.addActor({ id: "actor-a", itemId: 1, transform: compact([1, 0, 0]) })).toThrow();
    expect(model.toSnapshot()).toBe(before);
    expect(model.undoDepth).toBe(0);
  });

  it("reuses unchanged native and payload fallback matches without creating history", () => {
    const model = project([
      { ...actor("actor-a", compact([0, 0, 0])), nativeId: 0 },
      actor("actor-b", compact([1, 0, 0])),
    ]);
    const before = model.toSnapshot();
    const synchronized = model.commands.synchronizeMaterializedActors([
      { ...before.actors[0], sourceKey: 0, projectId: undefined },
      { ...before.actors[1], sourceKey: -1, projectId: undefined },
    ]);
    expect(synchronized.actorIdBySourceKey).toEqual({ 0: "actor-a", "-1": "actor-b" });
    expect(synchronized.addedActorIds).toEqual([]);
    expect(synchronized.removedActorIds).toEqual([]);
    expect(model.toSnapshot()).toBe(before);
    expect(model.undoDepth).toBe(0);
  });

  it("restores asynchronously with immutable ownership and cancellation", async () => {
    const original = project([actor("actor-a", compact([0, 0, 0]))]);
    const restored = await ProjectModel.fromSnapshotAsync(original.toSnapshot());
    expect(restored.toSnapshot()).toEqual(original.toSnapshot());
    expect(restored.actor("actor-a")).not.toBe(original.actor("actor-a"));
    expect(Object.isFrozen(restored.actor("actor-a")!.transform)).toBe(true);
    const abort = new AbortController();
    abort.abort();
    await expect(ProjectModel.fromSnapshotAsync(original.toSnapshot(), {}, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("uses an injected stable id factory and never exposes mutable project state", () => {
    const params = [10, 20];
    const model = project([actor("actor-a", compact([0, 0, 0]), params)], { idFactory: ids("id") });
    params.push(30);

    expect(model.actor("actor-a")?.params).toEqual([10, 20]);
    const created = model.commands.addActor({ itemId: 2, transform: compact([1, 0, 0]) });
    expect(created).toBe("id-1");

    const exposed = model.actor("actor-a")!;
    expect(Object.isFrozen(exposed)).toBe(true);
    expect(Object.isFrozen(exposed.params)).toBe(true);
    expect(() => (exposed.params as number[]).push(99)).toThrow();
    expect(model.actor("actor-a")?.params).toEqual([10, 20]);
  });
});

describe("revision, save acknowledgement and ephemeral history", () => {
  it("derives Dirty from revisions and never lets an old save acknowledge newer edits", () => {
    const model = project([actor("actor-a", compact([0, 0, 0]))]);
    expect(model.currentRevision).toBe(0);
    expect(model.lastSavedRevision).toBeNull();
    expect(model.dirty).toBe(true);

    const initial = model.captureSnapshot();
    model.commands.acknowledgeSaved(initial.snapshotRevision);
    expect(model.dirty).toBe(false);

    const objectId = model.commands.createSceneObject({ name: "One", memberActorIds: ["actor-a"] });
    const savedObjectRevision = model.captureSnapshot().snapshotRevision;
    model.commands.editSceneObjectActor(objectId, "actor-a", { params: [7] });
    expect(model.currentRevision).toBe(2);

    model.commands.acknowledgeSaved(savedObjectRevision);
    expect(model.lastSavedRevision).toBe(1);
    expect(model.dirty).toBe(true);
    model.commands.acknowledgeSaved(2);
    expect(model.dirty).toBe(false);
    model.commands.acknowledgeSaved(1);
    expect(model.lastSavedRevision).toBe(2);
    expect(model.dirty).toBe(false);
    expectCode(() => model.commands.acknowledgeSaved(99), "PROJECT_SAVE_REVISION_INVALID");
  });

  it("keeps currentRevision monotonic through undo/redo and omits history from snapshots", () => {
    const model = project([actor("actor-a", compact([0, 0, 0]))]);
    const objectId = model.commands.createSceneObject({ name: "One", memberActorIds: ["actor-a"] });
    model.commands.editSceneObjectActor(objectId, "actor-a", { params: [42] });
    expect(model.currentRevision).toBe(2);

    expect(model.commands.undo()).toBe(true);
    expect(model.currentRevision).toBe(3);
    expect(model.actor("actor-a")?.params).toEqual([]);
    expect(model.commands.redo()).toBe(true);
    expect(model.currentRevision).toBe(4);
    expect(model.actor("actor-a")?.params).toEqual([42]);

    const snapshot = model.toSnapshot();
    const reopened = ProjectModel.fromSnapshot(snapshot, { idFactory: ids("reopened") });
    expect(reopened.toSnapshot()).toEqual(snapshot);
    expect(reopened.currentRevision).toBe(4);
    expect(reopened.dirty).toBe(false);
    expect(reopened.canUndo).toBe(false);
    expect(reopened.commands.undo()).toBe(false);
  });

  it("collapses a compound intent into one revision and rolls failures back exactly", () => {
    const model = project([], { idFactory: ids("tx") });
    const committed = model.commands.transaction("Create compound object", () => {
      const first = model.commands.addActor({ itemId: 1, transform: compact([0, 0, 0]) });
      const second = model.commands.addActor({ itemId: 2, transform: compact([1, 0, 0]) });
      return model.commands.createSceneObject({ name: "Compound", memberActorIds: [first, second] });
    });
    expect(committed.changed).toBe(true);
    expect(model.currentRevision).toBe(1);
    expect(model.undoDepth).toBe(1);
    expect(model.undoLabel).toBe("Create compound object");
    expect(model.sceneObject(committed.result)?.memberActorIds).toEqual(["tx-1", "tx-2"]);

    const snapshot = model.toSnapshot();
    const undoDepth = model.undoDepth;
    expect(() => model.commands.transaction("Broken compound intent", () => {
      model.commands.addActor({ itemId: 3, transform: compact([2, 0, 0]) });
      model.commands.createSceneObject({ name: "Invalid", memberActorIds: ["missing"] });
    })).toThrow(ProjectDomainError);
    expect(model.toSnapshot()).toEqual(snapshot);
    expect(model.undoDepth).toBe(undoDepth);
    expect(model.canRedo).toBe(false);

    expect(model.commands.undo()).toBe(true);
    expect(model.sceneObjects).toEqual([]);
    expect(model.actors).toEqual([]);
    expect(model.commands.redo()).toBe(true);
    expect(model.currentRevision).toBe(3);
    expect(model.undoDepth).toBe(1);
    expect(model.sceneObject(committed.result)?.memberActorIds).toEqual(["tx-1", "tx-2"]);
  });

  it("restores the saved marker and an existing redo branch after a failed composite command", () => {
    const model = project();
    model.commands.addActor({ id: "actor-a", itemId: 1, transform: compact([0, 0, 0]) });
    model.commands.acknowledgeSaved(model.currentRevision);
    model.commands.addActor({ id: "actor-b", itemId: 2, transform: compact([1, 0, 0]) });
    expect(model.commands.undo()).toBe(true);
    expect(model.redoDepth).toBe(1);

    const before = model.toSnapshot();
    const lastSavedBefore = model.lastSavedRevision;
    const undoDepthBefore = model.undoDepth;
    const redoDepthBefore = model.redoDepth;
    const undoLabelBefore = model.undoLabel;
    const redoLabelBefore = model.redoLabel;
    const failure = new Error("composite failed after partial commands");
    let caught: unknown;
    try {
      model.commands.transaction("Fail with redo branch", () => {
        model.commands.addActor({ id: "actor-c", itemId: 3, transform: compact([2, 0, 0]) });
        model.commands.updateProjectSettings({ mapName: "must roll back" });
        throw failure;
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(failure);
    expect(model.toSnapshot()).toEqual(before);
    expect(model.lastSavedRevision).toBe(lastSavedBefore);
    expect(model.undoDepth).toBe(undoDepthBefore);
    expect(model.redoDepth).toBe(redoDepthBefore);
    expect(model.undoLabel).toBe(undoLabelBefore);
    expect(model.redoLabel).toBe(redoLabelBefore);
    expect(model.actor("actor-c")).toBeNull();
    expect(model.commands.redo()).toBe(true);
    expect(model.actor("actor-b")).not.toBeNull();
  });
});

describe("SceneObject V1", () => {
  it("keeps ordered direct members, computes a bounding-box origin, and reports capability intersections", () => {
    const model = project([
      actor("actor-a", compact([0, 0, 0])),
      actor("actor-b", free([250, 50, 0])),
    ]);
    const objectId = model.commands.createSceneObject({
      id: "object-1",
      name: "Mixed",
      memberActorIds: ["actor-b", "actor-a"],
    });
    const object = model.sceneObject(objectId)!;
    expect(object.memberActorIds).toEqual(["actor-b", "actor-a"]);
    expect(object.origin).toEqual([150, 50, 0]);

    const rejected = model.commands.planSceneObjectTransform(objectId, {
      kind: "scale",
      factor: [2, 2, 2],
    });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) throw new Error("unreachable");
    expect(rejected.incompatibleMembers).toEqual([{
      actorId: "actor-a",
      missingCapabilities: ["scale"],
    }]);

    const invalidStep = model.commands.planSceneObjectTransform(objectId, {
      kind: "rotate",
      rotation: [0, 45, 0],
    });
    expect(invalidStep.ok).toBe(false);
    if (invalidStep.ok) throw new Error("unreachable");
    expect(invalidStep.incompatibleMembers).toEqual([{
      actorId: "actor-a",
      missingCapabilities: ["rotate-step-90"],
    }]);
    expect(model.currentRevision).toBe(1);
  });

  it("applies a fresh transform plan atomically and rejects a stale plan", () => {
    const model = project([
      actor("actor-a", compact([0, 0, 0])),
      actor("actor-b", free([250, 50, 0])),
    ]);
    const objectId = model.commands.createSceneObject({ name: "Movable", memberActorIds: ["actor-a", "actor-b"] });
    const plan = model.commands.planSceneObjectTransform(objectId, { kind: "translate", delta: [100, 0, 50] });
    if (!plan.ok) throw new Error("translation should be applicable");
    expect(model.commands.applySceneObjectTransform(plan)).toBe(true);
    expect(model.sceneObject(objectId)?.origin).toEqual([250, 50, 50]);
    expect(model.actor("actor-a")?.transform).toEqual({ mode: 1, cell: [1, 0, 1], rotationIndex: 0 });
    expect(model.actor("actor-b")?.transform).toEqual({
      mode: 2,
      location: [350, 50, 50],
      scale: [1, 1, 1],
      rotation: [0, 0, 0],
    });

    const stale = model.commands.planSceneObjectTransform(objectId, { kind: "translate", delta: [100, 0, 0] });
    if (!stale.ok) throw new Error("translation should be applicable");
    model.commands.updateProjectSettings({ mapName: "A newer revision" });
    expectCode(() => model.commands.applySceneObjectTransform(stale), "PROJECT_PLAN_STALE");
  });

  it("maps world-axis shrinkage for each differently rotated object member", () => {
    const model = project([
      actor("turned", { mode: 2, location: [50, 0, 50], scale: [1, 0.0125, 0.0125], rotation: [0, 90, 0] }),
      actor("straight", { mode: 2, location: [50, 100, 50], scale: [1, 0.0125, 0.0125], rotation: [0, 0, 0] }),
    ]);
    const objectId = model.commands.createSceneObject({ name: "Slopes", memberActorIds: ["turned", "straight"] });
    const before = model.toSnapshot();
    const plan = model.commands.planSceneObjectTransform(objectId, { kind: "scale", factor: [1, 0.5, 1] });
    if (!plan.ok) throw new Error("slope shrinkage should be applicable");
    expect(model.commands.applySceneObjectTransform(plan)).toBe(true);
    expect(model.actor("turned")?.transform).toEqual({
      mode: 2, location: [50, 25, 50], scale: [0.5, 0.0125, 0.0125], rotation: [0, 90, 0],
    });
    expect(model.actor("straight")?.transform).toEqual({
      mode: 2, location: [50, 75, 50], scale: [1, 0.00625, 0.0125], rotation: [0, 0, 0],
    });
    const after = model.toSnapshot();
    expect(model.commands.undo()).toBe(true);
    expect(model.actors).toEqual(before.actors);
    expect(model.commands.redo()).toBe(true);
    expect(model.actors).toEqual(after.actors);
  });

  it("plans and applies free-actor scale and rotation about the object origin", () => {
    const model = project([
      actor("actor-a", free([0, 0, 0])),
      actor("actor-b", free([100, 0, 0])),
    ]);
    const objectId = model.commands.createSceneObject({
      id: "object-free",
      name: "Free actors",
      memberActorIds: ["actor-a", "actor-b"],
    });

    const scalePlan = model.commands.planSceneObjectTransform(objectId, {
      kind: "scale",
      factor: [2, 1, 1],
    });
    if (!scalePlan.ok) throw new Error("free-actor scale should be applicable");
    expect(model.commands.applySceneObjectTransform(scalePlan)).toBe(true);
    expect(model.actor("actor-a")?.transform).toEqual({
      mode: 2,
      location: [-50, 0, 0],
      scale: [2, 1, 1],
      rotation: [0, 0, 0],
    });
    expect(model.actor("actor-b")?.transform).toEqual({
      mode: 2,
      location: [150, 0, 0],
      scale: [2, 1, 1],
      rotation: [0, 0, 0],
    });

    const rotatePlan = model.commands.planSceneObjectTransform(objectId, {
      kind: "rotate",
      rotation: [0, 90, 0],
    });
    if (!rotatePlan.ok) throw new Error("free-actor rotation should be applicable");
    expect(model.commands.applySceneObjectTransform(rotatePlan)).toBe(true);
    expect(model.actor("actor-a")?.transform).toEqual({
      mode: 2,
      location: [50, -100, 0],
      scale: [2, 1, 1],
      rotation: [0, 90, 0],
    });
    expect(model.actor("actor-b")?.transform).toEqual({
      mode: 2,
      location: [50, 100, 0],
      scale: [2, 1, 1],
      rotation: [0, 90, 0],
    });
    expect(model.sceneObject(objectId)?.transform).toEqual({
      translation: [0, 0, 0],
      rotation: [0, 90, 0],
      scale: [2, 1, 1],
    });
  });

  it("recovers a saved zero-scale object and its rotated members", () => {
    const model = project([actor("slope", {
      mode: 2, location: [50, 50, 50], scale: [1, 0.0125, 0.0125], rotation: [0, 90, 0],
    })]);
    const objectId = model.commands.createSceneObject({ name: "Slope", memberActorIds: ["slope"] });
    const collapse = model.commands.planSceneObjectTransform(objectId, { kind: "scale", factor: [1, 0, 1] });
    if (!collapse.ok) throw new Error("expected supported scale");
    expect(model.commands.applySceneObjectTransform(collapse)).toBe(true);
    const reopened = ProjectModel.fromSnapshot(model.toSnapshot(), { idFactory: ids("reopen") });
    const recover = reopened.commands.planSceneObjectTransform(objectId, { kind: "scale", factor: [1, 1.25, 1] });
    if (!recover.ok) throw new Error("expected supported recovery");
    expect(reopened.commands.applySceneObjectTransform(recover)).toBe(true);
    expect(reopened.sceneObject(objectId)?.transform.scale).toEqual([1, 0.25, 1]);
    expect(reopened.actor("slope")?.transform).toEqual({
      mode: 2, location: [50, 50, 50], scale: [0.25, 0.0125, 0.0125], rotation: [0, 90, 0],
    });
    expect(reopened.commands.undo()).toBe(true);
    expect(reopened.actor("slope")?.transform).toMatchObject({ scale: [0, 0.0125, 0.0125] });
    expect(reopened.commands.redo()).toBe(true);
    expect(reopened.sceneObject(objectId)?.transform.scale).toEqual([1, 0.25, 1]);
  });

  it("supports internal editing, copy remapping, Unpack and deleting members without losing copied links/params", () => {
    const model = project([
      actor("actor-a", compact([0, 0, 0]), [10]),
      actor("actor-b", compact([1, 0, 0]), [20]),
    ], {
      idFactory: ids("copy"),
      links: [{ kind: "group", mainActorId: "actor-a", childActorIds: ["actor-b"] }],
    });
    const objectId = model.commands.createSceneObject({ id: "object-original", name: "Original", memberActorIds: ["actor-a", "actor-b"] });
    model.commands.editSceneObjectActor(objectId, "actor-b", { params: [200, 201] });
    expect(model.sceneObject(objectId)?.memberActorIds).toEqual(["actor-a", "actor-b"]);

    const copied = model.commands.copySceneObject(objectId, { id: "object-copy", offset: [100, 0, 0] });
    const copiedA = copied.actorIdMap["actor-a"];
    const copiedB = copied.actorIdMap["actor-b"];
    expect(model.actor(copiedA)?.actorId).toBe(0);
    expect(model.actor(copiedA)?.nativeId).toBeUndefined();
    expect(model.actor(copiedB)?.params).toEqual([200, 201]);
    expect(model.links).toContainEqual({ kind: "group", mainActorId: copiedA, childActorIds: [copiedB] });

    expect(model.commands.unpackSceneObject("object-copy")).toBe(true);
    expect(model.sceneObject("object-copy")).toBeNull();
    expect(model.actor(copiedA)).not.toBeNull();
    expect(model.commands.deleteSceneObject(objectId)).toBe(true);
    expect(model.actor("actor-a")).toBeNull();
    expect(model.actor("actor-b")).toBeNull();
    expect(model.actor(copiedA)).not.toBeNull();
    expect(model.links).toEqual([{ kind: "group", mainActorId: copiedA, childActorIds: [copiedB] }]);
  });
});

describe("project-local Prefab definitions and instances", () => {
  function prefabProject(): { model: ProjectModel; objectId: string } {
    const model = project([
      actor("actor-a", compact([0, 0, 0]), [10]),
      actor("actor-b", compact([1, 0, 0]), [20]),
    ], {
      idFactory: ids("prefab"),
      links: [{ kind: "group", mainActorId: "actor-a", childActorIds: ["actor-b"] }],
    });
    const objectId = model.commands.createSceneObject({ id: "object-source", name: "Source", memberActorIds: ["actor-a", "actor-b"] });
    return { model, objectId };
  }

  it("propagates definition revisions through references, invalidates resolution, and preserves instance transforms", () => {
    const { model, objectId } = prefabProject();
    const created = model.commands.createPrefabDefinitionFromObject(objectId, { id: "definition-1", name: "Door" });
    const instanceId = model.commands.createPrefabInstance(created.definitionId, {
      id: "instance-1",
      transform: { translation: [300, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    });
    const templateActor = created.templateActorIdMap["actor-b"];
    const first = model.resolvePrefabInstance(instanceId);
    expect(first.contentRevision).toBe(1);
    expect(first.actors.find((entry) => entry.id.endsWith(templateActor))?.params).toEqual([20]);
    expect(model.resolvePrefabInstance(instanceId)).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.actors[0].transform)).toBe(true);

    expect(model.commands.editPrefabTemplateActor(created.definitionId, templateActor, { params: [99] })).toBe(true);
    const updated = model.resolvePrefabInstance(instanceId);
    expect(updated.contentRevision).toBe(2);
    expect(updated.actors.find((entry) => entry.id.endsWith(templateActor))?.params).toEqual([99]);
    expect(model.prefabInstance(instanceId)?.instanceTransform.translation).toEqual([300, 0, 0]);
    expect(model.referenceIndex.byDefinition[created.definitionId]).toEqual([instanceId]);

    const copyId = model.commands.copyPrefabInstance(instanceId, { id: "instance-2", offset: [100, 0, 0] });
    expect(model.resolvePrefabInstance(instanceId)).toBe(updated);
    expect(model.prefabInstance(copyId)?.definitionId).toBe(created.definitionId);
    expect(model.prefabInstance(copyId)?.instanceTransform.translation).toEqual([400, 0, 0]);
    expectCode(() => model.commands.deletePrefabDefinition(created.definitionId), "PREFAB_DEFINITION_IN_USE");
  });

  it("applies editor transform deltas to the whole Prefab instance", () => {
    const { model, objectId } = prefabProject();
    const created = model.commands.createPrefabDefinitionFromObject(objectId, { id: "definition-transform" });
    model.commands.createPrefabInstance(created.definitionId, {
      id: "instance-transform",
      transform: { translation: [100, 200, 300], rotation: [0, 0, 0], scale: [1, 1, 1] },
    });

    expect(model.commands.transformPrefabInstance("instance-transform", {
      kind: "translate",
      delta: [-50, 25, 100],
    })).toBe(true);
    expect(model.commands.transformPrefabInstance("instance-transform", {
      kind: "rotate",
      rotation: [0, 90, 0],
    })).toBe(true);
    expect(model.prefabInstance("instance-transform")?.instanceTransform).toEqual({
      translation: [50, 225, 400],
      rotation: [0, 90, 0],
      scale: [1, 1, 1],
    });

    const scalable = project([actor("free-source", free([0, 0, 0]))], { idFactory: ids("scale-prefab") });
    const scalableObject = scalable.commands.createSceneObject({
      id: "free-object",
      name: "Free",
      memberActorIds: ["free-source"],
    });
    const scalableDefinition = scalable.commands.createPrefabDefinitionFromObject(scalableObject, {
      id: "free-definition",
    });
    scalable.commands.createPrefabInstance(scalableDefinition.definitionId, { id: "free-instance" });
    expect(scalable.commands.transformPrefabInstance("free-instance", {
      kind: "scale",
      factor: [2, 3, 4],
    })).toBe(true);
    expect(scalable.prefabInstance("free-instance")?.instanceTransform.scale).toEqual([2, 3, 4]);
  });

  it("recovers a saved collapsed Prefab instance without changing its template", () => {
    const model = project([actor("free-source", {
      mode: 2, location: [0, 0, 0], scale: [2, 0, 3], rotation: [0, 0, 0],
    })], { idFactory: ids("zero-prefab") });
    const objectId = model.commands.createSceneObject({ name: "Flat", memberActorIds: ["free-source"] });
    const definition = model.commands.createPrefabDefinitionFromObject(objectId);
    const templateBefore = model.prefabDefinition(definition.definitionId)?.objectTemplate;
    const instanceId = model.commands.createPrefabInstance(definition.definitionId);
    expect(model.commands.transformPrefabInstance(instanceId, { kind: "scale", factor: [0, 1, 1] })).toBe(true);
    const reopened = ProjectModel.fromSnapshot(model.toSnapshot(), { idFactory: ids("reopen") });
    expect(reopened.commands.transformPrefabInstance(instanceId, { kind: "scale", factor: [1.25, 1, 1] })).toBe(true);
    expect(reopened.prefabInstance(instanceId)?.instanceTransform.scale).toEqual([0.25, 1, 1]);
    expect(reopened.resolvePrefabInstance(instanceId).actors[0].transform).toMatchObject({ scale: [0.5, 0, 3] });
    expect(reopened.prefabDefinition(definition.definitionId)?.objectTemplate).toEqual(templateBefore);
    expect(reopened.commands.undo()).toBe(true);
    expect(reopened.resolvePrefabInstance(instanceId).actors[0].transform).toMatchObject({ scale: [0, 0, 3] });
    expect(reopened.commands.redo()).toBe(true);
    expect(reopened.resolvePrefabInstance(instanceId).actors[0].transform).toMatchObject({ scale: [0.5, 0, 3] });
  });

  it("updates a Definition from an Object with fresh template ids and refreshes every instance", () => {
    const { model, objectId } = prefabProject();
    const created = model.commands.createPrefabDefinitionFromObject(objectId, { id: "definition-from-object" });
    model.commands.createPrefabInstance(created.definitionId, { id: "instance-a" });
    model.commands.editSceneObjectActor(objectId, "actor-b", { params: [777] });

    const beforeIds = new Set(model.prefabDefinition(created.definitionId)!.objectTemplate.memberActorIds);
    const updated = model.commands.updatePrefabDefinitionFromObject(created.definitionId, objectId);
    const definition = model.prefabDefinition(created.definitionId)!;
    expect(updated).toEqual({ contentRevision: 2, affectedInstanceIds: ["instance-a"] });
    expect(definition.objectTemplate.actors[1].params).toEqual([777]);
    expect(definition.objectTemplate.memberActorIds.every((id) => !beforeIds.has(id))).toBe(true);
    expect(model.resolvePrefabInstance("instance-a").contentRevision).toBe(2);
    expect(model.undoLabel).toBe("用对象更新预制件");
  });

  it("rejects a definition replacement that invalidates an existing instance transform", () => {
    const model = project([actor("free-source", free([0, 0, 0]))], { idFactory: ids("compat") });
    const objectId = model.commands.createSceneObject({
      id: "free-object",
      name: "Scalable",
      memberActorIds: ["free-source"],
    });
    const created = model.commands.createPrefabDefinitionFromObject(objectId, { id: "free-definition" });
    model.commands.createPrefabInstance(created.definitionId, {
      id: "scaled-instance",
      transform: { translation: [0, 0, 0], rotation: [0, 0, 0], scale: [2, 2, 2] },
    });
    const before = model.toSnapshot();
    const sourceTemplate = model.prefabDefinition(created.definitionId)!.objectTemplate;
    const incompatible = {
      ...sourceTemplate,
      actors: sourceTemplate.actors.map((entry, index) => index === 0 ? {
        ...entry,
        transform: compact([0, 0, 0]),
        capabilities: { translate: true, rotateAxes: [false, true, false] as [boolean, boolean, boolean], scale: false },
      } : entry),
    };
    expectCode(
      () => model.commands.updatePrefabDefinition(created.definitionId, incompatible),
      "PREFAB_TRANSFORM_UNSUPPORTED",
    );
    expect(model.toSnapshot()).toEqual(before);
  });

  it("makes update-from-object a zero-write rejection when an existing instance transform becomes unsupported", () => {
    const model = project([
      actor("free-source", free([0, 0, 0])),
      actor("compact-source", compact([1, 0, 0])),
    ], { idFactory: ids("from-object-compat") });
    const freeObject = model.commands.createSceneObject({
      id: "free-object",
      name: "Scalable",
      memberActorIds: ["free-source"],
    });
    const compactObject = model.commands.createSceneObject({
      id: "compact-object",
      name: "Compact replacement",
      memberActorIds: ["compact-source"],
    });
    const created = model.commands.createPrefabDefinitionFromObject(freeObject, { id: "definition-from-free" });
    model.commands.createPrefabInstance(created.definitionId, {
      id: "scaled-instance",
      transform: { translation: [20, 30, 40], rotation: [0, 0, 0], scale: [2, 2, 2] },
    });
    const resolvedBefore = model.resolvePrefabInstance("scaled-instance");
    const snapshotBefore = model.toSnapshot();
    const revisionBefore = model.currentRevision;
    const undoDepthBefore = model.undoDepth;
    const redoDepthBefore = model.redoDepth;

    expectCode(
      () => model.commands.updatePrefabDefinitionFromObject(created.definitionId, compactObject),
      "PREFAB_TRANSFORM_UNSUPPORTED",
    );
    expect(model.toSnapshot()).toEqual(snapshotBefore);
    expect(model.currentRevision).toBe(revisionBefore);
    expect(model.undoDepth).toBe(undoDepthBefore);
    expect(model.redoDepth).toBe(redoDepthBefore);
    expect(model.resolvePrefabInstance("scaled-instance")).toEqual(resolvedBefore);
    expect(model.prefabInstance("scaled-instance")?.instanceTransform).toEqual({
      translation: [20, 30, 40],
      rotation: [0, 0, 0],
      scale: [2, 2, 2],
    });
  });

  it("detaches an instance into ordinary remapped actors and preserves template links", () => {
    const { model, objectId } = prefabProject();
    const created = model.commands.createPrefabDefinitionFromObject(objectId, { id: "definition-1" });
    const instanceId = model.commands.createPrefabInstance(created.definitionId, {
      id: "instance-1",
      transform: { translation: [200, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    });
    const detached = model.commands.detachPrefabInstance(instanceId, "Detached");
    expect(model.prefabInstance(instanceId)).toBeNull();
    expect(detached.objectIds).toHaveLength(1);
    expect(model.sceneObject(detached.objectIds[0])?.name).toBe("Detached");
    const detachedA = detached.actorIdMap[created.templateActorIdMap["actor-a"]];
    const detachedB = detached.actorIdMap[created.templateActorIdMap["actor-b"]];
    expect(model.actor(detachedA)?.params).toEqual([10]);
    expect(model.actor(detachedA)?.actorId).toBe(0);
    expect(model.links).toContainEqual({ kind: "group", mainActorId: detachedA, childActorIds: [detachedB] });
  });

  it("preserves complete Objects plus loose structures and rejects partial Object selection", () => {
    const model = project([
      actor("actor-a", compact([0, 0, 0]), [10]),
      actor("actor-b", compact([1, 0, 0]), [20]),
      actor("actor-loose", compact([2, 0, 0]), [30]),
    ], {
      idFactory: ids("mixed-prefab"),
      links: [{ kind: "group", mainActorId: "actor-a", childActorIds: ["actor-b", "actor-loose"] }],
    });
    model.commands.createSceneObject({
      id: "object-source",
      name: "Gate",
      memberActorIds: ["actor-a", "actor-b"],
    });

    const beforePartial = model.toSnapshot();
    expectCode(
      () => model.commands.createPrefabDefinitionFromSelection(["actor-a", "actor-loose"]),
      "PROJECT_INVALID_INPUT",
    );
    expect(model.toSnapshot()).toEqual(beforePartial);

    const created = model.commands.createPrefabDefinitionFromSelection(
      ["actor-a", "actor-b", "actor-loose"],
      { id: "mixed-definition", name: "Gate set" },
    );
    const template = model.prefabDefinition(created.definitionId)!.objectTemplate;
    expect(template.objects).toEqual([{
      id: expect.any(String),
      name: "Gate",
      memberActorIds: [
        created.templateActorIdMap["actor-a"],
        created.templateActorIdMap["actor-b"],
      ],
    }]);
    expect(template.objects?.[0].memberActorIds).not.toContain(created.templateActorIdMap["actor-loose"]);

    const instanceId = model.commands.createPrefabInstance(created.definitionId, { id: "mixed-instance" });
    const detached = model.commands.detachPrefabInstance(instanceId);
    expect(detached.objectIds).toHaveLength(1);
    const restoredObject = model.sceneObject(detached.objectIds[0]);
    const detachedLoose = detached.actorIdMap[created.templateActorIdMap["actor-loose"]];
    expect(restoredObject?.memberActorIds).toEqual([
      detached.actorIdMap[created.templateActorIdMap["actor-a"]],
      detached.actorIdMap[created.templateActorIdMap["actor-b"]],
    ]);
    expect(model.sceneObjects.some((object) => object.memberActorIds.includes(detachedLoose))).toBe(false);
  });

  it("rejects overrides, nesting and cycles with stable errors", () => {
    const { model, objectId } = prefabProject();
    const created = model.commands.createPrefabDefinitionFromObject(objectId, { id: "definition-1" });
    expectCode(() => model.commands.createPrefabInstance(created.definitionId, {
      id: "override-instance",
      overrides: { color: "red" },
    }), "PREFAB_OVERRIDES_UNSUPPORTED");

    const template = structuredClone(model.prefabDefinition(created.definitionId)!.objectTemplate);
    const cyclic: PrefabObjectTemplate = { ...template, nestedDefinitionIds: ["cycle"] };
    expectCode(() => model.commands.createPrefabDefinition({
      id: "cycle",
      name: "Cycle",
      template: cyclic,
    }), "PREFAB_CYCLE_DETECTED");
    expectCode(() => model.commands.createPrefabDefinition({
      id: "nested",
      name: "Nested",
      template: { ...template, nestedDefinitionIds: [created.definitionId] },
    }), "PREFAB_NESTING_UNSUPPORTED");
  });
});

describe("materialized EditorModel reconciliation", () => {
  it("keeps stable ids, adds and removes Actors atomically, and rebuilds links", () => {
    const model = project([
      { id: "existing", nativeId: 4, itemId: 1, actorId: 41, transform: compact([0, 0, 0]) },
      { id: "removed", nativeId: 8, itemId: 2, actorId: 82, transform: free([200, 0, 0]) },
    ], { idFactory: ids("sync") });
    model.commands.createSceneObject({ id: "object", name: "Kept", memberActorIds: ["existing", "removed"] });

    const result = model.commands.synchronizeMaterializedActors([
      { sourceKey: 2, nativeId: 2, itemId: 1, actorId: 41, transform: compact([1, 0, 0]) },
      { sourceKey: -1, itemId: 3, actorId: 0, transform: free([300, 0, 0]) },
    ], [{ kind: "group", mainSourceKey: 2, childSourceKeys: [-1] }]);

    expect(result.actorIdBySourceKey).toEqual({ "2": "existing", "-1": "sync-1" });
    expect(result.addedActorIds).toEqual(["sync-1"]);
    expect(result.removedActorIds).toEqual(["removed"]);
    expect(model.actors.map((entry) => entry.id)).toEqual(["existing", "sync-1"]);
    expect(model.actor("existing")?.nativeId).toBe(2);
    expect(model.sceneObject("object")?.memberActorIds).toEqual(["existing"]);
    expect(model.links).toEqual([{ kind: "group", mainActorId: "existing", childActorIds: ["sync-1"] }]);
    expect(model.undoLabel).toBe("同步项目结构体");
  });

  it("drops an Object when every physical member was deleted", () => {
    const model = project([{ id: "only", nativeId: 0, itemId: 1, transform: compact([0, 0, 0]) }]);
    model.commands.createSceneObject({ id: "object", name: "Gone", memberActorIds: ["only"] });
    model.commands.synchronizeMaterializedActors([]);
    expect(model.actors).toEqual([]);
    expect(model.sceneObject("object")).toBeNull();
  });

  it("preserves matching priority while skipping actors already claimed through another index", () => {
    const shared = { itemId: 1, transform: compact([0, 0, 0]), color: null, params: [] } as const;
    const model = project([
      { id: "project-match", nativeId: 7, actorId: 70, ...shared },
      { id: "native-match", nativeId: 7, actorId: 70, ...shared },
      { id: "payload-match", actorId: 0, ...shared },
    ]);

    const result = model.commands.synchronizeMaterializedActors([
      { sourceKey: 1, projectId: "project-match", nativeId: 999, actorId: 999, ...shared },
      { sourceKey: 2, nativeId: 7, actorId: 0, ...shared },
      { sourceKey: 3, actorId: 70, ...shared },
    ]);

    expect(result.actorIdBySourceKey).toEqual({
      "1": "project-match",
      "2": "native-match",
      "3": "payload-match",
    });
    expect(result.addedActorIds).toEqual([]);
    expect(result.removedActorIds).toEqual([]);
  });

  it("claims duplicate Ord and payload buckets in original Actor order", () => {
    const payload = { itemId: 4, transform: compact([2, 0, 0]), color: [1, 2, 3] as [number, number, number], params: [8] };
    const model = project([
      { id: "ord-first", actorId: 44, ...payload },
      { id: "ord-second", actorId: 44, ...payload },
      { id: "payload-first", actorId: 0, ...payload },
      { id: "payload-second", actorId: 0, ...payload },
    ]);

    const result = model.commands.synchronizeMaterializedActors([
      { sourceKey: 1, actorId: 44, ...payload },
      { sourceKey: 2, actorId: 44, ...payload },
      { sourceKey: 3, actorId: 0, ...payload },
      { sourceKey: 4, actorId: 0, ...payload },
    ]);

    expect(result.actorIdBySourceKey).toEqual({
      "1": "ord-first",
      "2": "ord-second",
      "3": "payload-first",
      "4": "payload-second",
    });
  });

  it("matches equal transform payloads independently of object key insertion order", () => {
    const reorderedTransform = {
      rotationIndex: 0,
      cell: [2, 3, 4],
      mode: 1,
    } as EditorTransform;
    const model = project([{
      id: "stable-reordered",
      itemId: 9,
      actorId: 0,
      transform: reorderedTransform,
      color: [9, 8, 7],
      params: [6],
    }]);

    const result = model.commands.synchronizeMaterializedActors([{
      sourceKey: -1,
      itemId: 9,
      actorId: 0,
      transform: compact([2, 3, 4]),
      color: [9, 8, 7],
      params: [6],
    }]);

    expect(result.actorIdBySourceKey).toEqual({ "-1": "stable-reordered" });
    expect(result.addedActorIds).toEqual([]);
    expect(result.removedActorIds).toEqual([]);
  });
});

describe("round-trip snapshots and deterministic export", () => {
  it("normalizes missing definitions to Broken and blocks export", () => {
    const model = project([actor("actor-a", compact([0, 0, 0]))], { idFactory: ids("broken") });
    const objectId = model.commands.createSceneObject({ id: "object-1", name: "Source", memberActorIds: ["actor-a"] });
    const definition = model.commands.createPrefabDefinitionFromObject(objectId, { id: "definition-1" });
    model.commands.createPrefabInstance(definition.definitionId, { id: "instance-1" });
    const brokenSnapshot = {
      ...structuredClone(model.toSnapshot()),
      prefabDefinitions: [],
    };

    const reopened = ProjectModel.fromSnapshot(brokenSnapshot, { idFactory: ids("repair") });
    expect(reopened.prefabInstance("instance-1")?.status).toBe("broken");
    expectCode(() => reopened.flattenForExport(), "PREFAB_BROKEN_REFERENCE");
  });

  it("flattens project actors and prefab instances in stable order with deterministic links", () => {
    const model = project([
      actor("z-actor", compact([5, 0, 0]), [5]),
      actor("a-actor", compact([0, 0, 0]), [1]),
      actor("b-actor", compact([1, 0, 0]), [2]),
    ], {
      idFactory: ids("flat"),
      links: [{ kind: "group", mainActorId: "a-actor", childActorIds: ["b-actor"] }],
    });
    const objectId = model.commands.createSceneObject({ id: "object-1", name: "Source", memberActorIds: ["a-actor", "b-actor"] });
    const definition = model.commands.createPrefabDefinitionFromObject(objectId, { id: "definition-1" });
    model.commands.createPrefabInstance(definition.definitionId, { id: "instance-z" });
    model.commands.createPrefabInstance(definition.definitionId, {
      id: "instance-a",
      transform: { translation: [200, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
    });

    const first = model.flattenForExport();
    const second = model.flattenForExport();
    expect(second).toEqual(first);
    expect(first.actors.map((entry) => entry.id)).toEqual(
      [...first.actors.map((entry) => entry.id)].sort(),
    );
    expect(first.actors).toHaveLength(7);
    expect(first.links).toHaveLength(3);

    const snapshot = model.toSnapshot();
    const reopened = ProjectModel.fromSnapshot(snapshot, { idFactory: ids("roundtrip") });
    expect(reopened.toSnapshot()).toEqual(snapshot);
    expect(reopened.flattenForExport()).toEqual(first);
  });
});
