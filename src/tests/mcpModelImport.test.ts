import { afterEach, describe, expect, it } from "vitest";
import type { ItemCatalogEntry } from "../api/contracts";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { Cell } from "../editor/cells";
import { createMapEngineAdapter, MapEngineAdapterError } from "../mcp/adapter";
import {
  DEFAULT_MODEL_RESOLUTION,
  ModelImportError,
  ModelUploads,
  decodeModelChunk,
  modelImportOptions,
  planActors,
  planSummary,
} from "../mcp/modelImport";
import type { MapEngineAdapterContext, MapEngineApplicationState } from "../mcp/types";
import { useEditorStore } from "../state/editorStore";
import { encodeOverlay } from "../editor/overlay";
import type { ModelPlan, ModelPlanRequest } from "../tools/modelVoxel/planModel";
import { planModel } from "../tools/modelVoxel/planModel";
import type { LoadedModel } from "../tools/modelVoxel/loadModel";
import type { ModelVoxelWorkerClient } from "../tools/modelVoxel/planInWorker";

// 中文：模型导入的单元测试——分片上传、方案转 actor，以及适配层的三个动作。

/** A unit cube as OBJ: twelve triangles, no materials, so no sidecar files. */
const CUBE_OBJ = [
  "v 0 0 0", "v 1 0 0", "v 1 1 0", "v 0 1 0",
  "v 0 0 1", "v 1 0 1", "v 1 1 1", "v 0 1 1",
  "f 1 4 3 2", "f 5 6 7 8",
  "f 1 2 6 5", "f 2 3 7 6", "f 3 4 8 7", "f 4 1 5 8",
  "",
].join("\n");

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function base64Of(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function item(id: number, patch: Partial<ItemCatalogEntry> = {}): ItemCatalogEntry {
  return {
    id,
    name: `Block ${id}`,
    description: "Building block",
    blueprint: "",
    category: "Blocks",
    colorable: true,
    order: id,
    maxCount: 0,
    unlockType: "",
    transformMode: 1,
    icon: "",
    customProperty: [],
    customDefaults: [],
    connectItemId: 0,
    childItemId: 0,
    paramScale: null,
    ...patch,
  };
}

function fixture(options: { solver?: () => ModelVoxelWorkerClient; actors?: Cell[] } = {}) {
  const begin = (cells: Cell[]) => {
    const { buffer } = encodeOverlay(cells.map((cell, index) => ({
      id: index,
      itemId: 1,
      actorId: 0,
      transform: { mode: 1 as const, cell, rotationIndex: 0 },
      color: [1, 1, 1] as [number, number, number],
      params: [],
    })));
    return useEditorStore.getState().beginSession(buffer, { x: 16, y: 16, z: 16 });
  };
  begin(options.actors ?? []);
  useEditorStore.getState().setEnabled(true);
  const rows = [
    item(1),
    item(7, { name: "Slope", transformMode: 2 }),
    item(63, { name: "Glass", transformMode: 3 }),
    item(112, { name: "Portal", connectItemId: 113 }),
    item(999),
  ];
  const catalog: ItemLookup = {
    byId: new Map(rows.map((row) => [row.id, row])),
    paintableItemIds: [1, 7, 63],
    itemParams: {},
    attributeById: new Map(),
  };
  const context: MapEngineAdapterContext = {
    getState: (): MapEngineApplicationState => {
      const editor = useEditorStore.getState();
      const model = editor.model;
      return {
        model,
        currentMap: { id: "map", name: "Test map", sceneKey: "test" },
        itemCatalog: catalog,
        projectRevision: 0,
        phase: "ready",
        editing: editor.enabled,
        tool: editor.tool,
        busy: editor.editJobActive || editor.drag !== null,
        readOnly: false,
        readOnlyReason: null,
        preview: false,
        dirty: model?.dirty ?? false,
        canUndo: model?.canUndo ?? false,
        canRedo: model?.canRedo ?? false,
        undoLabel: model?.undoLabel ?? null,
        redoLabel: model?.redoLabel ?? null,
        historyJumpAvailable: model?.historyJumpAvailable ?? false,
        dragActive: editor.drag !== null,
        busyReasons: [],
        requiresCoordinatedTraversal: false,
      };
    },
    mutate: (run) => useEditorStore.getState().mutate(run),
    runHistory: (direction) => useEditorStore.getState().mutate((model) => model[direction]()),
    clearSelectionPreview: () => undefined,
    ...(options.solver ? { modelSolver: options.solver } : {}),
  };
  const adapter = createMapEngineAdapter(context);
  const snapshot = () => adapter.handle("get_state", {}) as { map_session_id: string; revision: number };
  // The bridge awaits every action, so a synchronous refusal arrives as a
  // rejection there; the harness has to do the same or the two differ.
  const run = (action: string, params: Record<string, unknown>) =>
    Promise.resolve().then(() => adapter.handle(action, params) as Promise<Record<string, unknown>>);
  const mutate = (action: string, params: Record<string, unknown> = {}) => {
    const { map_session_id, revision } = snapshot();
    return run(action, { map_session_id, expected_revision: revision, ...params });
  };
  const attempt = (action: string, params: Record<string, unknown> = {}) =>
    run(action, params).then(() => null, adapterError);
  return { adapter, snapshot, mutate, attempt };
}

/** The solve runs in a worker in the browser; here it runs on the main thread. */
function inlineSolver(): () => ModelVoxelWorkerClient {
  return () => {
    let loaded: LoadedModel | null = null;
    return {
      sendModel: async (model: LoadedModel) => {
        loaded = model;
      },
      // The worker keeps the transferred source and re-attaches it, which is
      // exactly why the plan message itself must not carry one.
      plan: async (request: Omit<ModelPlanRequest, "source">) =>
        planModel({ ...request, source: sourceOf(loaded!) }),
      terminate: () => undefined,
    } as unknown as ModelVoxelWorkerClient;
  };
}

function sourceOf(model: LoadedModel): ModelPlanRequest["source"] {
  return model.voxels
    ? { kind: "voxels", voxels: model.voxels }
    : { kind: "mesh", geometry: model.geometry!, materials: model.materials };
}

function adapterError(error: unknown): MapEngineAdapterError {
  expect(error).toBeInstanceOf(MapEngineAdapterError);
  return error as MapEngineAdapterError;
}

afterEach(() => useEditorStore.getState().endSession());

describe("model upload buffer", () => {
  it("appends chunks in order and hands back the whole file", () => {
    const uploads = new ModelUploads();
    const bytes = bytesOf(CUBE_OBJ);
    const half = Math.floor(bytes.length / 2);
    const first = uploads.append(null, "cube.obj", 0, bytes.subarray(0, half), bytes.length);
    expect(first.received).toBe(half);
    expect(first.complete).toBe(false);
    const second = uploads.append(first.upload_id, null, half, bytes.subarray(half), null);
    expect(second.complete).toBe(true);
    expect(Array.from(uploads.bytes(first.upload_id).bytes)).toEqual(Array.from(bytes));
  });

  it("treats a replayed chunk as a no-op instead of doubling the bytes", () => {
    const uploads = new ModelUploads();
    const bytes = bytesOf(CUBE_OBJ);
    const first = uploads.append(null, "cube.obj", 0, bytes, bytes.length);
    const replay = uploads.append(first.upload_id, null, 0, bytes, bytes.length);
    expect(replay.received).toBe(bytes.length);
    expect(uploads.bytes(first.upload_id).bytes.length).toBe(bytes.length);
  });

  it("refuses gaps, partial overlaps and unknown ids", () => {
    const uploads = new ModelUploads();
    const bytes = bytesOf(CUBE_OBJ);
    expect(() => uploads.append(null, "cube.obj", 4, bytes, bytes.length)).toThrow(ModelImportError);
    const first = uploads.append(null, "cube.obj", 0, bytes.subarray(0, 10), bytes.length);
    // Ten bytes are in; a chunk starting at 5 would overlap them.
    expect(() => uploads.append(first.upload_id, null, 5, bytes, null))
      .toThrow(/cannot be reordered or partially overlap/);
    expect(() => uploads.append("nope", null, 0, bytes, null)).toThrow(/Unknown upload/);
  });

  it("will not read a file before the declared length arrives", () => {
    const uploads = new ModelUploads();
    const bytes = bytesOf(CUBE_OBJ);
    const first = uploads.append(null, "cube.obj", 0, bytes, bytes.length + 5);
    expect(() => uploads.bytes(first.upload_id)).toThrow(/not complete/);
  });

  it("refuses a name the loader cannot read", () => {
    const uploads = new ModelUploads();
    expect(() => uploads.append(null, "cube.txt", 0, bytesOf("x"), null)).toThrow(/name must end in one of/);
  });

  it("decodes base64 chunks the way the bridge delivers them", () => {
    expect(Array.from(decodeModelChunk(base64Of(bytesOf("obj"))))).toEqual(Array.from(bytesOf("obj")));
  });
});

describe("model import options", () => {
  it("defaults to an adaptive, house-height import of item 1", () => {
    expect(modelImportOptions({ origin: [0, 0, 0] })).toMatchObject({
      origin: [0, 0, 0],
      mode: "adaptive",
      resolution: DEFAULT_MODEL_RESOLUTION,
      itemIds: [1],
      merge: true,
      plate: true,
    });
  });

  it("refuses target_size outside full-size, where cubic voxels are not negotiable", () => {
    expect(() => modelImportOptions({ origin: [0, 0, 0], target_size: [4, 4, 4] }))
      .toThrow(/target_size needs mode full-size/);
    expect(() => modelImportOptions({ origin: [0, 0, 0], mode: "full-size" }))
      .toThrow(/full-size needs target_size/);
    expect(modelImportOptions({ origin: [0, 0, 0], mode: "full-size", target_size: [4, 2, 3] }).targetSize)
      .toEqual([4, 2, 3]);
  });

  it("requires an origin", () => {
    expect(() => modelImportOptions({})).toThrow(/origin is required/);
  });
});

describe("plan to actors", () => {
  function plan(patch: Partial<ModelPlan>): ModelPlan {
    return {
      kind: "model",
      generationMode: "voxel",
      voxelSize: 1,
      counts: { x: 1, y: 1, z: 1 },
      mins: new Float32Array([2, 3, 4]),
      sizes: new Float32Array([1, 1, 1]),
      positions: new Float32Array([250, 350, 400]),
      scales: new Float32Array([1, 1, 1]),
      rotations: new Float32Array([0, 0, 0]),
      oriented: new Uint8Array([0]),
      transformModes: new Uint8Array([1]),
      itemIds: new Uint16Array([1]),
      dyes: new Float32Array([1, 0.5, 0.25]),
      rendered: new Uint8Array([255, 128, 64]),
      compact: new Uint8Array([1]),
      blocks: 1,
      span: { x: 1, y: 1, z: 1 },
      stats: {
        voxels: 1, surface: 1, interior: 0, blocks: 1, compact: 1, axisAligned: 0,
        scaled: 0, bytes: 38, shades: 1, clipped: 0, meanError: 0, maxError: 0,
        reachable: [0, 255], mix: [{ itemId: 1, count: 1 }], degenerate: 0,
      },
      ...patch,
    };
  }

  it("turns a compact block into a cell record, not a scaled one", () => {
    const [actor] = planActors(plan({}));
    expect(actor.transform).toEqual({ mode: 1, cell: [2, 3, 4], rotationIndex: 0 });
    expect(actor.color).toEqual([1, 0.5, 0.25]);
    expect(actor.itemId).toBe(1);
  });

  it("keeps the pose of a plate, pivot and angle included", () => {
    const [actor] = planActors(plan({
      transformModes: new Uint8Array([2]),
      itemIds: new Uint16Array([7]),
      oriented: new Uint8Array([1]),
      positions: new Float32Array([150.5, 275, 80]),
      scales: new Float32Array([0, 2, 1.5]),
      rotations: new Float32Array([0, 45, 0]),
      mins: new Float32Array([1, 2, 0.5]),
      sizes: new Float32Array([0.5, 2, 1.5]),
    }));
    expect(actor.transform).toEqual({
      mode: 2,
      location: [15050, 27500, 8000],
      scale: [0, 2, 1.5],
      rotation: [0, 45, 0],
    });
  });

  it("rounds a mode-3 scale to the integer the record can hold", () => {
    const [actor] = planActors(plan({
      transformModes: new Uint8Array([3]),
      itemIds: new Uint16Array([63]),
      positions: new Float32Array([100, 100, 0]),
      scales: new Float32Array([2, 3, 1]),
    }));
    expect(actor.transform).toEqual({ mode: 3, location: [10000, 10000, 0], scale: [2, 3, 1] });
  });

  it("refuses a compact block that is not a unit cube on the lattice", () => {
    expect(() => planActors(plan({ sizes: new Float32Array([2, 1, 1]) })))
      .toThrow(/not a unit cube on the lattice/);
  });

  it("summarises the box a plan covers", () => {
    const summary = planSummary(plan({
      mins: new Float32Array([2, 3, 4, 5, 6, 7]),
      sizes: new Float32Array([1, 1, 1, 2, 2, 2]),
      blocks: 2,
    }));
    expect(summary.bounds_cells).toEqual({ min: [2, 3, 4], max: [7, 8, 9] });
  });
});

describe("model import through the adapter", () => {
  it("uploads, plans and places a model in one history entry", async () => {
    const { adapter, mutate, snapshot } = fixture({ solver: inlineSolver() });
    const bytes = bytesOf(CUBE_OBJ);
    const uploaded = await adapter.handle("upload_model", {
      name: "cube.obj",
      offset: 0,
      data_base64: base64Of(bytes),
      byte_length: bytes.length,
    }) as { upload_id: string; complete: boolean };
    expect(uploaded.complete).toBe(true);

    const planned = await adapter.handle("plan_model", {
      upload_id: uploaded.upload_id,
      options: { origin: [2, 2, 0], resolution: 8, mode: "voxel" },
    }) as { plan: { blocks: number; bounds_cells: { min: number[]; max: number[] } }; upload_id: string };
    expect(planned.plan.blocks).toBeGreaterThan(0);
    // Nothing is written by planning.
    expect((snapshot() as { revision: number }).revision).toBe(0);

    const applied = await mutate("apply_model", { upload_id: uploaded.upload_id }) as {
      placed_count: number;
      planned_blocks: number;
      plan: { blocks: number };
    };
    expect(applied.placed_count).toBe(applied.planned_blocks);
    expect(applied.placed_count).toBe(planned.plan.blocks);

    const listed = await adapter.handle("list_actors", { limit: 4096 }) as { total: number };
    expect(listed.total).toBe(applied.placed_count);
    // The plan is spent: a second apply has nothing to place.
    await expect(mutate("apply_model", { upload_id: uploaded.upload_id })).rejects.toThrow(/No plan/);
  });

  it("answers a repeated plan from the one it already solved", async () => {
    let solved = 0;
    const counting = (): ModelVoxelWorkerClient => {
      let loaded: LoadedModel | null = null;
      return {
        sendModel: async (model: LoadedModel) => {
          loaded = model;
        },
        plan: async (request: Omit<ModelPlanRequest, "source">) => {
          solved += 1;
          return planModel({ ...request, source: sourceOf(loaded!) });
        },
        terminate: () => undefined,
      } as unknown as ModelVoxelWorkerClient;
    };
    const { adapter } = fixture({ solver: counting });
    const bytes = bytesOf(CUBE_OBJ);
    const uploaded = await adapter.handle("upload_model", {
      name: "cube.obj", offset: 0, data_base64: base64Of(bytes), byte_length: bytes.length,
    }) as { upload_id: string };
    const options = { origin: [2, 2, 0], resolution: 6, mode: "voxel" };

    const first = await adapter.handle("plan_model", { upload_id: uploaded.upload_id, options }) as {
      plan: { blocks: number }; reused?: boolean;
    };
    const again = await adapter.handle("plan_model", { upload_id: uploaded.upload_id, options }) as {
      plan: { blocks: number }; reused?: boolean;
    };
    // A solve can outlive the bridge's request timeout; the retry must answer
    // from the plan already in hand rather than rasterise the model twice.
    expect(solved).toBe(1);
    expect(again.reused).toBe(true);
    expect(again.plan.blocks).toBe(first.plan.blocks);

    // Different options are a different question, so they do solve again.
    await adapter.handle("plan_model", {
      upload_id: uploaded.upload_id,
      options: { ...options, resolution: 4 },
    });
    expect(solved).toBe(2);
  });

  it("hands the worker a solve request without the transferred model", async () => {
    // sendModel transfers the geometry buffers into the worker. A plan request
    // that still carried them would be structured-cloned on the way in, and
    // cloning a detached ArrayBuffer throws, so the second message must not
    // repeat the source the first one already handed over.
    const order: string[] = [];
    let solved: Record<string, unknown> | null = null;
    const strict = (): ModelVoxelWorkerClient => {
      let loaded: LoadedModel | null = null;
      return {
        sendModel: async (model: LoadedModel) => {
          order.push("model");
          loaded = model;
        },
        plan: async (request: Omit<ModelPlanRequest, "source">) => {
          order.push("plan");
          solved = request as unknown as Record<string, unknown>;
          return planModel({ ...request, source: sourceOf(loaded!) });
        },
        terminate: () => undefined,
      } as unknown as ModelVoxelWorkerClient;
    };
    const { adapter } = fixture({ solver: strict });
    const bytes = bytesOf(CUBE_OBJ);
    const uploaded = await adapter.handle("upload_model", {
      name: "cube.obj", offset: 0, data_base64: base64Of(bytes), byte_length: bytes.length,
    }) as { upload_id: string };

    await adapter.handle("plan_model", {
      upload_id: uploaded.upload_id,
      options: { origin: [2, 2, 0], resolution: 6, mode: "voxel" },
    });

    expect(order).toEqual(["model", "plan"]);
    expect(solved).not.toBeNull();
    expect(Object.keys(solved ?? {})).not.toContain("source");
    expect(solved).toMatchObject({ resolution: 6 });
  });

  it("refuses to drop a model onto occupied cells unless overwrite is given", async () => {
    const { adapter, mutate } = fixture({ solver: inlineSolver(), actors: [[2, 2, 0]] });
    const bytes = bytesOf(CUBE_OBJ);
    const uploaded = await adapter.handle("upload_model", {
      name: "cube.obj", offset: 0, data_base64: base64Of(bytes), byte_length: bytes.length,
    }) as { upload_id: string };
    await adapter.handle("plan_model", {
      upload_id: uploaded.upload_id,
      options: { origin: [2, 2, 0], resolution: 8, mode: "voxel" },
    });

    const refused = await mutate("apply_model", { upload_id: uploaded.upload_id }).catch(adapterError);
    expect(refused.code).toBe("CELL_OCCUPIED");
    expect(refused.details).toMatchObject({ sample_cells: [[2, 2, 0]] });

    const replaced = await mutate("apply_model", { upload_id: uploaded.upload_id, overwrite: true }) as {
      placed_count: number;
    };
    expect(replaced.placed_count).toBeGreaterThan(0);
  });

  it("reports an unsupported block before the worker is asked to solve anything", async () => {
    const { adapter, attempt } = fixture({ solver: inlineSolver() });
    const bytes = bytesOf(CUBE_OBJ);
    const uploaded = await adapter.handle("upload_model", {
      name: "cube.obj", offset: 0, data_base64: base64Of(bytes), byte_length: bytes.length,
    }) as { upload_id: string };
    const error = await attempt("plan_model", {
      upload_id: uploaded.upload_id,
      options: { origin: [0, 0, 0], item_ids: [112] },
    });
    expect(error?.code).toBe("MODEL_ITEM_UNSUPPORTED");
    expect(error?.details).toMatchObject({ item_id: 112 });
  });

  it("refuses a plan for an upload that never arrived", async () => {
    const { attempt } = fixture({ solver: inlineSolver() });
    const error = await attempt("plan_model", {
      upload_id: "missing",
      options: { origin: [0, 0, 0] },
    });
    expect(error?.code).toBe("MODEL_UPLOAD_UNKNOWN");
  });

  it("rejects a plan whose model does not fit the map", async () => {
    const { adapter, attempt } = fixture({ solver: inlineSolver() });
    const bytes = bytesOf(CUBE_OBJ);
    const uploaded = await adapter.handle("upload_model", {
      name: "cube.obj", offset: 0, data_base64: base64Of(bytes), byte_length: bytes.length,
    }) as { upload_id: string };
    const error = await attempt("plan_model", {
      upload_id: uploaded.upload_id,
      options: { origin: [14, 14, 0], resolution: 8, mode: "voxel" },
    });
    expect(error?.code).toBe("MODEL_OUT_OF_BOUNDS");
  });

  it("drops a held upload on request", async () => {
    const { adapter } = fixture({ solver: inlineSolver() });
    const bytes = bytesOf(CUBE_OBJ);
    const uploaded = await adapter.handle("upload_model", {
      name: "cube.obj", offset: 0, data_base64: base64Of(bytes), byte_length: bytes.length,
    }) as { upload_id: string };
    const discarded = await adapter.handle("discard_model", { upload_id: uploaded.upload_id }) as {
      released: boolean;
      held: string[];
    };
    expect(discarded.released).toBe(true);
    expect(discarded.held).not.toContain(uploaded.upload_id);
  });
});
