// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  projectDomainExportPlan,
  synchronizeProjectMaterialization,
} from "../App";
import type { EditorActor } from "../editor/actors";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import { discardUnreachableProjectionCoverage } from "../project/editorHistoryCoverage";
import { ProjectModel, type NativeBaselineDescriptor } from "../project/model";

const BASELINE: NativeBaselineDescriptor = {
  source: "generated",
  path: "native/base.data",
  profileId: "native-v7-default",
  profileRevision: 1,
  gameBuildId: "export-sync-test",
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

describe("Project export synchronization", () => {
  it("does not reuse a different Ord-zero Actor when deletion has compacted native indexes", () => {
    const actors: EditorActor[] = [1, 2].map((x, id) => ({
      id,
      itemId: 1,
      actorId: 0,
      transform: { mode: 1, cell: [x, 0, 0], rotationIndex: 0 },
      color: null,
      params: [],
    }));
    const { buffer } = encodeOverlay(actors);
    const editor = new EditorModel(buffer, { x: 128, y: 128, z: 128 });
    const project = ProjectModel.create({
      id: "project-compacted-source",
      name: "Compacted source",
      settings: {
        mapName: "Compacted source",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: { ...BASELINE, sourceActorCount: 3 },
      actors: actors.map((actor, index) => ({
        ...actor,
        id: `actor-${index + 1}`,
        nativeId: index + 1,
      })),
    });
    project.commands.createSceneObject({ name: "Second", id: "object-second", memberActorIds: ["actor-2"] });

    // Legacy nativeId=1 now points at the next same-item, Ord-zero source row.
    const projection = synchronizeProjectMaterialization(project, editor, new Map([[1, "actor-1"]]));
    expect([...projection]).toEqual([[0, "actor-1"], [1, "actor-2"]]);
    expect(project.actor("actor-1")?.transform).toEqual(actors[0].transform);
    expect(project.actor("actor-2")?.transform).toEqual(actors[1].transform);
    expect(project.sceneObject("object-second")?.memberActorIds).toEqual(["actor-2"]);
  });

  it("retains precise pristine source records but persists actual Editor changes", () => {
    const preciseTransform: Extract<EditorActor["transform"], { mode: 2 }> = {
      mode: 2,
      location: [100.123456789, 0, 0],
      scale: [1.234567891, 1, 1],
      rotation: [0, 45.123456789, 0],
    };
    const precise: EditorActor = {
      id: 0,
      itemId: 7,
      actorId: 100,
      transform: preciseTransform,
      color: [12, 34, 56],
      params: [1.234567891],
    };
    const { buffer } = encodeOverlay([precise]);
    const editor = new EditorModel(buffer, { x: 128, y: 128, z: 128 });
    const project = ProjectModel.create({
      id: "project-precise-source",
      name: "Precise source",
      settings: {
        mapName: "Precise source",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: { ...BASELINE, sourceActorCount: 1 },
      actors: [{ ...precise, id: "precise-actor", nativeId: 0 }],
    });
    const initial = project.actor("precise-actor");
    const revision = project.currentRevision;
    let projection = new Map([[0, "precise-actor"]]);
    expect(editor.actor(0)?.transform).not.toEqual(precise.transform);

    projection = synchronizeProjectMaterialization(project, editor, projection);
    expect(project.currentRevision).toBe(revision);
    expect(project.actor("precise-actor")).toBe(initial);

    editor.transaction("Move precise source", (draft) => {
      draft.set(0, {
        ...editor.actor(0)!,
        transform: { ...preciseTransform, location: [200.987654321, 0, 0] },
        color: [90, 80, 70],
        params: [9.87654321],
      });
    });
    projection = synchronizeProjectMaterialization(project, editor, projection);
    expect(project.actor("precise-actor")).toMatchObject({
      transform: { ...precise.transform, location: [200.987654321, 0, 0] },
      color: [90, 80, 70],
      params: [9.87654321],
    });

    expect(editor.undo()).toBe(true);
    expect(project.commands.undo()).toBe(true);
    synchronizeProjectMaterialization(project, editor, projection);
    expect(project.actor("precise-actor")).toBe(initial);
    expect(project.actor("precise-actor")?.transform).toEqual(precise.transform);
  });

  it("does not revive a deleted domain-only Object Actor in the native export plan", () => {
    const { buffer } = encodeOverlay([]);
    const editor = new EditorModel(buffer, { x: 128, y: 128, z: 128 });
    const editorId = editor.place({
      cell: [1, 2, 3],
      itemId: 1,
      rotationIndex: 0,
      color: null,
    })!;
    const project = ProjectModel.create({
      id: "project-export-sync",
      name: "Export sync",
      settings: {
        mapName: "Export sync",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: BASELINE,
      actors: [],
    }, { idFactory: () => "domain-actor" });

    let projection = synchronizeProjectMaterialization(project, editor, new Map());
    project.commands.createSceneObject({
      id: "object-1",
      name: "Object 1",
      memberActorIds: [projection.get(editorId)!],
    });
    expect(editor.erase([editorId])).toBe(true);

    const stalePlan = projectDomainExportPlan(project, editor, { pairs: [], groups: [] }, projection);
    expect(stalePlan?.added).toHaveLength(1);

    projection = synchronizeProjectMaterialization(project, editor, projection);
    expect(projection.size).toBe(0);
    expect(project.actors).toEqual([]);
    expect(project.sceneObjects).toEqual([]);
    expect(projectDomainExportPlan(project, editor, { pairs: [], groups: [] }, projection)).toBeNull();
  });

  it("covers every retained Editor command when the older Project base checkpoint was evicted", () => {
    const sourceActors: Omit<EditorActor, "id">[] = [0, 1, 2].map((x) => ({
      itemId: 1,
      actorId: 0,
      transform: { mode: 1 as const, cell: [x, 0, 0] as [number, number, number], rotationIndex: 0 },
      color: null,
      params: [],
    }));
    const { buffer } = encodeOverlay(sourceActors.map((actor, id) => ({ ...actor, id })));
    const editor = new EditorModel(
      buffer,
      { x: 128, y: 128, z: 128 },
      undefined,
      undefined,
      null,
      null,
      { maxEntries: 1, totalBytes: 10_000, commandBytes: 2_000 },
    );
    const project = ProjectModel.create({
      id: "project-history-eviction",
      name: "History eviction",
      settings: {
        mapName: "History eviction",
        gameMode: 13,
        mapSize: 128,
        skyLevelNameIndex: 0,
        groundNameIndex: 0,
      },
      nativeBaseline: BASELINE,
      actors: sourceActors.map((actor, nativeId) => ({
        ...actor,
        id: `actor-${nativeId}`,
        nativeId,
      })),
    });
    project.commands.createSceneObject({
      id: "object-history-eviction",
      name: "History object",
      memberActorIds: ["actor-0", "actor-1", "actor-2"],
    });
    let projection = new Map<number, string>([
      [0, "actor-0"],
      [1, "actor-1"],
      [2, "actor-2"],
    ]);
    const materializationBase = editor.historyStateToken;
    expect(editor.erase([0], "Delete first")).toBe(true);
    expect(editor.erase([1], "Delete second")).toBe(true);
    expect(editor.hasHistoryState(materializationBase)).toBe(false);

    const coverage = editor.persistentHistoryTransitionsFrom(materializationBase)
      ?? editor.persistentHistoryTransitionsFrom(editor.retainedHistoryOriginStateToken);
    expect(coverage?.map(({ label }) => label)).toEqual(["Delete second"]);

    projection = synchronizeProjectMaterialization(project, editor, projection);
    expect(project.actors.map(({ id }) => id)).toEqual(["actor-2"]);

    const transition = coverage?.[0];
    expect(transition).toBeDefined();
    expect(editor.jumpHistoryState(transition!.beforeStateToken)).toBe(true);
    while (project.undoLabel === "Synchronize editor projection") {
      expect(project.commands.undo()).toBe(true);
    }
    projection = synchronizeProjectMaterialization(project, editor, projection);
    expect(project.actors.map(({ id }) => id)).toEqual(["actor-1", "actor-2"]);
    expect(project.sceneObject("object-history-eviction")?.memberActorIds)
      .toEqual(["actor-1", "actor-2"]);

    expect(editor.jumpHistoryState(transition!.afterStateToken)).toBe(true);
    while (project.undoLabel === "Synchronize editor projection") {
      expect(project.commands.undo()).toBe(true);
    }
    projection = synchronizeProjectMaterialization(project, editor, projection);
    expect(project.actors.map(({ id }) => id)).toEqual(["actor-2"]);
    expect(project.sceneObject("object-history-eviction")?.memberActorIds).toEqual(["actor-2"]);
    expect([...projection.entries()]).toEqual([[2, "actor-2"]]);
  });

  it("drops abandoned projection redo coverage before a new Editor redo branch runs", () => {
    const actors: Omit<EditorActor, "id">[] = [0, 1].map((x) => ({
      itemId: 1,
      actorId: 0,
      transform: { mode: 1 as const, cell: [x, 0, 0] as [number, number, number], rotationIndex: 0 },
      color: null,
      params: [],
    }));
    const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
    const editor = new EditorModel(buffer, { x: 128, y: 128, z: 128 });
    const beforeA = editor.historyStateToken;
    expect(editor.erase([0], "A")).toBe(true);
    const afterA = editor.historyStateToken;
    expect(editor.undo()).toBe(true);

    // C starts at the same source state as A and discards A's Editor future.
    expect(editor.erase([1], "C")).toBe(true);
    expect(editor.undo()).toBe(true);
    expect(editor.historyStateToken).toBe(beforeA);
    expect(editor.hasHistoryState(afterA)).toBe(false);
    expect(editor.redoLabel).toBe("C");

    const coverage = [{
      projectionCoverage: true,
      editorStateBefore: beforeA,
      editorStateAfter: afterA,
    }];
    expect(discardUnreachableProjectionCoverage(
      coverage,
      "redo",
      (state) => editor.hasHistoryState(state),
    )).toBe(1);
    expect(coverage).toEqual([]);
    expect(editor.redo()).toBe(true);
    expect(editor.actor(0)).not.toBeNull();
    expect(editor.actor(1)).toBeNull();
  });
});
