// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { EditorTransform } from "../editor/actors";
import { actorCell } from "../editor/actors";
import { EditorModel } from "../editor/model";
import { encodeOverlay } from "../editor/overlay";
import {
  planPrefabPlacement,
  planPreparedPrefabPlacement,
  preparePrefabPlacement,
} from "../editor/prefabPlacement";
import {
  ProjectModel,
  type IdFactory,
  type NativeBaselineDescriptor,
  type NewActorRecord,
  type ProjectSettings,
} from "../project/model";

const SETTINGS: ProjectSettings = {
  mapName: "Prefab placement",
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

function ids(prefix = "placement"): IdFactory {
  let next = 0;
  return () => `${prefix}-${++next}`;
}

function actor(id: string, transform: EditorTransform, itemId = 1): NewActorRecord {
  return {
    id,
    itemId,
    transform,
    color: [255, 255, 255],
    params: [],
  };
}

function compact(cell: [number, number, number]): EditorTransform {
  return { mode: 1, cell, rotationIndex: 0 };
}

function free(location: [number, number, number]): EditorTransform {
  return { mode: 2, location, scale: [1, 1, 1], rotation: [0, 0, 0] };
}

function projectWithDefinition(
  actors: readonly NewActorRecord[],
  name = "Placement kit",
): { project: ProjectModel; definitionId: string } {
  const project = ProjectModel.create({
    id: "project-placement",
    name: "Prefab placement",
    settings: SETTINGS,
    nativeBaseline: BASELINE,
    actors,
  }, { idFactory: ids() });
  const definition = project.commands.createPrefabDefinitionFromSelection(
    actors.map((entry) => entry.id as string),
    { id: "definition-placement", name },
  );
  return { project, definitionId: definition.definitionId };
}

function editorOf(
  actors: readonly Omit<Parameters<typeof encodeOverlay>[0][number], "id">[] = [],
  bounds = { x: 16, y: 16, z: 16 },
): EditorModel {
  const encoded = encodeOverlay(actors.map((entry, id) => ({ ...entry, id })));
  return new EditorModel(encoded.buffer, bounds);
}

function compactEditorActor(cell: [number, number, number], itemId = 1) {
  return {
    itemId,
    actorId: 0,
    transform: compact(cell),
    color: [255, 255, 255] as [number, number, number],
    params: [],
  };
}

function sortedActorCells(plan: ReturnType<typeof planPrefabPlacement>) {
  return plan.actors.map((entry) => actorCell(entry.transform))
    .sort((left, right) => left[2] - right[2] || left[1] - right[1] || left[0] - right[0]);
}

describe("Prefab placement planning", () => {
  it("resolves a mixed Prefab without state changes and commits the exact preview transform", () => {
    const { project, definitionId } = projectWithDefinition([
      actor("compact-source", compact([1, 1, 0])),
      actor("free-source", free([275, 150, 25]), 7),
    ], "Mixed kit");
    const editor = editorOf();
    const revisionBefore = project.currentRevision;

    const plan = planPrefabPlacement(project, editor, {
      definitionId,
      targetCell: [10, 11, 3],
      yawQuarterTurns: 1,
    });

    expect(plan.valid).toBe(true);
    expect(plan.definitionName).toBe("Mixed kit");
    expect(plan.definitionRevision).toBe(1);
    expect(plan.anchorCell).toEqual([10, 11, 3]);
    expect(plan.actors).toHaveLength(2);
    expect(plan.actors.find((entry) => entry.transform.mode === 1)?.transform).toMatchObject({
      mode: 1,
      cell: [10, 11, 3],
    });
    expect(plan.transform.translation.every((value) => value % 100 === 0)).toBe(true);
    expect(plan.footprintCells).toEqual([[10, 11, 3]]);
    expect(project.currentRevision).toBe(revisionBefore);
    expect(project.prefabInstances).toEqual([]);
    expect(() => encodeOverlay(plan.actors)).not.toThrow();

    project.commands.createPrefabInstance(definitionId, {
      id: "committed-instance",
      transform: plan.transform,
    });
    const committed = project.resolvePrefabInstance("committed-instance");
    expect(committed.actors.map((entry) => entry.transform)).toEqual(
      plan.actors.map((entry) => entry.transform),
    );
  });

  it("places a three-level compact column upward from the target cell", () => {
    const { project, definitionId } = projectWithDefinition([
      actor("column-bottom", compact([2, 3, 0])),
      actor("column-middle", compact([2, 3, 1])),
      actor("column-top", compact([2, 3, 2])),
    ], "Vertical column");

    const plan = planPrefabPlacement(project, editorOf(), {
      definitionId,
      targetCell: [6, 7, 0],
    });

    expect(plan.valid).toBe(true);
    expect(sortedActorCells(plan)).toEqual([
      [6, 7, 0],
      [6, 7, 1],
      [6, 7, 2],
    ]);
    expect(plan.blockers).toEqual([]);
  });

  it("uses the bottom compact member as anchor even when the template lists the top first", () => {
    const { project, definitionId } = projectWithDefinition([
      actor("column-top", compact([4, 4, 2])),
      actor("column-bottom", compact([4, 4, 0])),
    ], "Unordered column");

    const plan = planPrefabPlacement(project, editorOf(), {
      definitionId,
      targetCell: [8, 9, 0],
    });

    expect(plan.valid).toBe(true);
    expect(sortedActorCells(plan)).toEqual([
      [8, 9, 0],
      [8, 9, 2],
    ]);
  });

  it("still rejects a bottom-anchored column whose top crosses the grid ceiling", () => {
    const { project, definitionId } = projectWithDefinition([
      actor("column-bottom", compact([1, 1, 0])),
      actor("column-middle", compact([1, 1, 1])),
      actor("column-top", compact([1, 1, 2])),
    ], "Ceiling column");
    const editor = editorOf([], { x: 8, y: 8, z: 4 });

    const plan = planPrefabPlacement(project, editor, {
      definitionId,
      targetCell: [3, 3, 2],
    });

    expect(plan.valid).toBe(false);
    expect(sortedActorCells(plan)).toEqual([
      [3, 3, 2],
      [3, 3, 3],
      [3, 3, 4],
    ]);
    expect(plan.blockers).toContainEqual(expect.objectContaining({
      code: "PREFAB_PLACEMENT_OUT_OF_BOUNDS",
      details: expect.objectContaining({ cells: [[3, 3, 4]] }),
    }));
  });

  it("returns an invalid but renderable plan when the whole Prefab crosses map bounds", () => {
    const { project, definitionId } = projectWithDefinition([
      actor("edge-a", compact([0, 0, 0])),
      actor("edge-b", compact([1, 0, 0])),
    ]);
    const editor = editorOf([], { x: 4, y: 4, z: 4 });

    const plan = planPrefabPlacement(project, editor, {
      definitionId,
      targetCell: [3, 2, 1],
    });

    expect(plan.valid).toBe(false);
    expect(plan.actors).toHaveLength(2);
    expect(plan.footprintCells).toEqual([[3, 2, 1], [4, 2, 1]]);
    expect(plan.cellBounds).toEqual({ min: [3, 2, 1], max: [4, 2, 1] });
    expect(plan.blockers).toContainEqual(expect.objectContaining({
      code: "PREFAB_PLACEMENT_OUT_OF_BOUNDS",
    }));
  });

  it("finds persistent and projected overlaps through the multi-owner cell query", () => {
    const { project, definitionId } = projectWithDefinition([
      actor("overlap-a", compact([0, 0, 0])),
      actor("overlap-b", compact([1, 0, 0])),
    ]);
    const editor = editorOf([compactEditorActor([5, 5, 0])]);
    editor.reconcileProjectedActors([{
      stableKey: "projected-overlap",
      ownerId: "existing-prefab",
      actor: compactEditorActor([6, 5, 0]),
    }]);
    const idsInCells = vi.spyOn(editor, "idsInCells");

    const plan = planPrefabPlacement(project, editor, {
      definitionId,
      targetCell: [5, 5, 0],
    });

    expect(plan.valid).toBe(true);
    expect(idsInCells).toHaveBeenCalledWith([[5, 5, 0], [6, 5, 0]]);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toMatchObject({ code: "PREFAB_PLACEMENT_OVERLAP" });
    expect(plan.warnings[0].details).toMatchObject({
      persistentActorIds: [0],
      projectedActorIds: [expect.any(Number)],
    });
  });

  it("keeps a ghost at the target while blocking a yaw unsupported by a mode-3 member", () => {
    const { project, definitionId } = projectWithDefinition([
      actor("scale-only", { mode: 3, location: [50, 50, 0], scale: [2, 2, 2] }, 63),
    ]);
    const plan = planPrefabPlacement(project, editorOf(), {
      definitionId,
      targetCell: [7, 8, 2],
      yawQuarterTurns: 1,
    });

    expect(plan.valid).toBe(false);
    expect(plan.actors).toHaveLength(1);
    expect(actorCell(plan.actors[0].transform)).toEqual([7, 8, 2]);
    expect(plan.blockers).toContainEqual(expect.objectContaining({
      code: "PREFAB_PLACEMENT_TRANSFORM_UNSUPPORTED",
    }));
  });

  it("resolves a large Definition once while hover targets keep collision checks live", () => {
    const sourceActors = Array.from({ length: 1024 }, (_, index) => (
      actor(`large-${index}`, compact([index % 32, Math.floor(index / 32), 0]))
    ));
    const { project, definitionId } = projectWithDefinition(sourceActors, "Large kit");
    const editor = editorOf([], { x: 128, y: 128, z: 8 });
    const prefabDefinition = vi.spyOn(project, "prefabDefinition");
    const resolvePrefabDefinition = vi.spyOn(project, "resolvePrefabDefinition");
    const idsInCells = vi.spyOn(editor, "idsInCells");
    const prepared = preparePrefabPlacement(project, { definitionId, yawQuarterTurns: 1 });
    const definitionCalls = prefabDefinition.mock.calls.length;
    const resolveCalls = resolvePrefabDefinition.mock.calls.length;
    const plans = Array.from({ length: 24 }, (_, index) => planPreparedPrefabPlacement(
      project,
      editor,
      prepared,
      [32 + index, 32, 0],
      { detailedCellLimit: 8 },
    ));

    expect(prefabDefinition).toHaveBeenCalledTimes(definitionCalls);
    expect(resolvePrefabDefinition).toHaveBeenCalledTimes(resolveCalls);
    expect(idsInCells).toHaveBeenCalledTimes(plans.length);
    expect(plans.every((plan) => plan.ghostActors === prepared.actors)).toBe(true);
    expect(plans.every((plan) => plan.actorCount === sourceActors.length)).toBe(true);
    expect(plans.every((plan) => plan.footprintDetailed === false)).toBe(true);
    expect(new Set(plans.map((plan) => plan.ghostTranslation.join(","))).size).toBe(plans.length);
  });
});
