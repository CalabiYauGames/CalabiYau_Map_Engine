import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemCatalogEntry } from "../api/contracts";
import type { ItemLookup } from "../api/loadItemCatalog";
import type { EditorActor } from "../editor/actors";
import type { Cell } from "../editor/cells";
import { encodeOverlay } from "../editor/overlay";
import { createMapEngineAdapter, MapEngineAdapterError } from "../mcp/adapter";
import type { MapEngineAdapterContext, MapEngineApplicationState } from "../mcp/types";
import { ProjectModel } from "../project/model";
import { useEditorStore } from "../state/editorStore";

interface Snapshot {
  map_session_id: string;
  revision: number;
  can_undo: boolean;
  can_redo: boolean;
}

function item(id = 1, patch: Partial<ItemCatalogEntry> = {}): ItemCatalogEntry {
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

function actor(id: number, cell: Cell, itemId = 1): EditorActor {
  return {
    id,
    itemId,
    actorId: 0,
    transform: { mode: 1, cell, rotationIndex: 0 },
    color: [1, 1, 1],
    params: [],
  };
}

function fixture(actors: EditorActor[] = []) {
  const begin = (inputs: EditorActor[]) => {
    const { buffer } = encodeOverlay(inputs);
    return useEditorStore.getState().beginSession(buffer, { x: 16, y: 16, z: 16 });
  };
  begin(actors);
  useEditorStore.getState().setEnabled(true);
  const rows = [
    item(),
    item(7, { name: "Slope", transformMode: 2, customProperty: [1], customDefaults: [3] }),
    item(5, { name: "Solid", transformMode: 3, colorable: false }),
    item(63, { name: "Glass", transformMode: 3, colorable: false }),
    item(112, { name: "Portal", connectItemId: 113 }),
    item(113, { name: "" }),
    item(200, { name: "Scoreboard", childItemId: 201 }),
    item(201, { name: "Score zone" }),
    item(999),
  ];
  const catalog: ItemLookup = {
    byId: new Map(rows.map((row) => [row.id, row])),
    paintableItemIds: [1, 7, 112],
    itemParams: { 7: [3] },
    attributeById: new Map(),
  };
  const overrides: Partial<MapEngineApplicationState> = {};
  const context: MapEngineAdapterContext = {
    getState: () => {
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
        ...overrides,
      };
    },
    mutate: (run) => useEditorStore.getState().mutate(run),
    runHistory: vi.fn((direction: "undo" | "redo") => {
      useEditorStore.getState().mutate((model) => model[direction]());
    }),
    clearSelectionPreview: vi.fn(),
  };
  const adapter = createMapEngineAdapter(context);
  const snapshot = () => adapter.handle("get_state", {}) as Snapshot;
  const mutate = (action: string, params: Record<string, unknown> = {}) => {
    const { map_session_id, revision } = snapshot();
    return adapter.handle(action, {
      map_session_id,
      expected_revision: revision,
      ...params,
    }) as Record<string, unknown>;
  };
  return { adapter, context, overrides, snapshot, mutate, begin, catalog };
}

function expectError(code: string, operation: () => unknown): void {
  try {
    operation();
    throw new Error(`Expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(MapEngineAdapterError);
    expect((error as MapEngineAdapterError).code).toBe(code);
  }
}

function errorOf(operation: () => unknown): MapEngineAdapterError {
  try {
    operation();
  } catch (error) {
    return error as MapEngineAdapterError;
  }
  throw new Error("Expected the operation to fail");
}

afterEach(() => useEditorStore.getState().endSession());

describe("MCP map adapter queries", () => {
  it("reports no open map without exposing filesystem paths", () => {
    const { adapter, overrides } = fixture();
    overrides.model = null;
    overrides.currentMap = null;
    expect(adapter.handle("get_state", {})).toMatchObject({
      map_session_id: null,
      map: null,
      revision: 0,
      selection: [],
    });
    expectError("NO_MAP", () => adapter.handle("list_actors", {}));
  });

  it("lists only palette items, with search and bounded pagination", () => {
    const { adapter } = fixture();
    expect(adapter.handle("list_items", { limit: 1 })).toMatchObject({
      total: 7,
      offset: 0,
      limit: 1,
      items: [{ item_id: 1, build_kind: "voxel", placeable: true, connect_item_id: 0, child_item_id: 0 }],
    });
    expect(adapter.handle("list_items", { query: "scoreboard" })).toMatchObject({
      total: 1,
      items: [{ item_id: 200, placeable: true, child_item_id: 201 }],
    });
    expect(adapter.handle("list_items", { query: "portal" })).toMatchObject({
      total: 1,
      items: [{ item_id: 112, placeable: false }],
    });
    expectError("INVALID_PARAMS", () => adapter.handle("list_items", { limit: 4097 }));
    expectError("INVALID_PARAMS", () => adapter.handle("list_items", { offset: -1 }));
  });

  it("returns editor IDs and filters actors without confusing native actorId zero", () => {
    const { adapter, mutate, snapshot } = fixture([actor(0, [0, 0, 0]), actor(1, [1, 0, 0], 7)]);
    expect(adapter.handle("list_actors", { limit: 1 })).toMatchObject({
      total: 2,
      actors: [{ editor_id: 0, item_id: 1, cell: [0, 0, 0] }],
    });
    mutate("select_actors", { actor_ids: [1] });
    expect(adapter.handle("list_actors", { selected_only: true })).toMatchObject({
      actors: [{ editor_id: 1, selected: true }],
      total: 1,
    });
    expect(adapter.handle("list_actors", { item_id: 1 })).toMatchObject({ total: 1 });
    expect(adapter.handle("list_actors", {
      map_session_id: snapshot().map_session_id,
      expected_revision: snapshot().revision,
    })).toMatchObject({ total: 2 });
  });

  it("includes domain-only history changes in optimistic revisions", () => {
    const { snapshot, overrides } = fixture();
    const first = snapshot();
    overrides.projectRevision = 3;
    expect(snapshot().revision).toBe(first.revision + 3);
  });

  it("keeps revisions monotonic through actual domain-only undo and redo", () => {
    const { adapter, context, snapshot, mutate } = fixture();
    const domain = ProjectModel.create({
      id: "test-domain",
      name: "Domain",
      settings: { mapName: "Map", gameMode: 13, mapSize: 0, skyLevelNameIndex: 0, groundNameIndex: 0 },
      nativeBaseline: {
        source: "generated",
        path: "native/base.data",
        profileId: "native-v7-default",
        profileRevision: 1,
        gameBuildId: "test-build",
        dataFileVersion: 7,
        baseGameMode: 13,
        baseMapSize: 0,
        byteLength: 64,
        sha256: "00".repeat(32),
        writerBuildId: "test-writer",
        parserBuildId: "test-parser",
        sourceActorCount: 0,
        sourceAnchorDigest: "11".repeat(32),
      },
    });
    const originalGetState = context.getState;
    context.getState = () => ({
      ...originalGetState(),
      projectRevision: domain.currentRevision,
      canUndo: domain.canUndo,
      canRedo: domain.canRedo,
    });
    context.runHistory = (direction) => { domain.commands[direction](); };
    const before = snapshot();
    domain.commands.updateProjectSettings({ mapName: "Changed" });
    const edited = snapshot();
    expect(edited.revision).toBeGreaterThan(before.revision);
    expect(mutate("undo")).toMatchObject({ changed: true, can_redo: true });
    const undone = snapshot();
    expect(undone.revision).toBeGreaterThan(edited.revision);
    expect(useEditorStore.getState().model!.revision).toBe(0);
    expectError("REVISION_CONFLICT", () => adapter.handle("redo", {
      map_session_id: edited.map_session_id,
      expected_revision: edited.revision,
    }));
    expect(mutate("redo")).toMatchObject({ changed: true, can_undo: true });
    expect(snapshot().revision).toBeGreaterThan(undone.revision);
  });
});

describe("MCP map adapter mutations", () => {
  it("places one actor and returns its assigned editor id", () => {
    const { mutate } = fixture();
    const token = useEditorStore.getState().renderToken;
    const result = mutate("place_actor", {
      item_id: 7,
      cell: [2, 3, 4],
      rotation_index: 1,
      color_linear_rgb: [-2, 0.1234567, 5],
    });
    expect(result).toMatchObject({
      changed: true,
      actor: { editor_id: -1, item_id: 7, cell: [2, 3, 4], transform_mode: 2 },
    });
    const placed = useEditorStore.getState().model!.actor(-1)!;
    expect(placed.transform).toEqual({
      mode: 2,
      location: [250, 350, 400],
      rotation: [0, 90, 0],
      scale: [1, 1, 1],
    });
    expect(placed.params).toEqual([3]);
    expect(placed.color).toEqual([-2, Math.fround(0.1234567), 5]);
    expect(useEditorStore.getState().renderToken).toBeGreaterThan(token);
  });

  it("places valid batch entries in one revision and one undo step", () => {
    const { mutate, snapshot } = fixture([actor(0, [0, 0, 0])]);
    const before = snapshot();
    const result = mutate("place_actors", { placements: [
      { item_id: 1, cell: [1, 0, 0], color_linear_rgb: [0.2, 0.4, 0.6] },
      { item_id: 5, cell: [2, 0, 0], color_linear_rgb: [0.1, 0.2, 0.3] },
      { item_id: 7, cell: [3, 0, 0], rotation_index: 2 },
    ] });
    expect(result).toMatchObject({ changed: true, revision: before.revision + 1, placed_actors: [
      { index: 0, item_id: 1, cell: [1, 0, 0] }, { index: 1, item_id: 5, cell: [2, 0, 0] }, { index: 2, item_id: 7, cell: [3, 0, 0] },
    ], placement_errors: [] });
    expect(useEditorStore.getState().model!.canUndo).toBe(true);
    mutate("undo");
    expect(useEditorStore.getState().model!.counts().total).toBe(1);
  });

  it("reports per-placement duplicate, occupied, and invalid errors while placing the rest", () => {
    const { mutate } = fixture([actor(0, [0, 0, 0])]);
    const result = mutate("place_actors", { placements: [
      { item_id: 1, cell: [1, 0, 0] },
      { item_id: 5, cell: [1, 0, 0] },
      { item_id: 1, cell: [0, 0, 0] },
      { item_id: 65535, cell: [2, 0, 0] },
      { item_id: 1, cell: [3.5, 0, 0] },
    ] });
    expect(result).toMatchObject({ placed_actors: [{ index: 0, cell: [1, 0, 0] }], placement_errors: [
      { index: 1, reason: "DUPLICATE_CELL" },
      { index: 2, reason: "CELL_OCCUPIED" },
      { index: 3, reason: "ITEM_NOT_PLACEABLE" },
      { index: 4, reason: "INVALID_PARAMS" },
    ] });
  });

  it("rejects batches above the placement limit as a whole request", () => {
    const { mutate } = fixture();
    expectError("BATCH_TOO_LARGE", () => mutate("place_actors", {
      placements: Array.from({ length: 4097 }, () => ({ item_id: 1, cell: [0, 0, 0] })),
    }));
    expect(useEditorStore.getState().model!.counts().total).toBe(0);
  });

  it("ignores dye on non-colorable items and leaves tool preferences alone", () => {
    const { mutate } = fixture();
    const editor = useEditorStore.getState();
    editor.setTool("paint");
    editor.setItemId(7);
    editor.setColor([0.1, 0.2, 0.3]);
    mutate("place_actor", { item_id: 5, cell: [1, 1, 0], color_linear_rgb: [5, 6, 7] });
    expect(useEditorStore.getState().model!.actor(-1)?.color).toBeNull();
    expect(useEditorStore.getState().tool).toBe("paint");
    expect(useEditorStore.getState().itemId).toBe(7);
    expect(useEditorStore.getState().color).toEqual([0.1, 0.2, 0.3].map(Math.fround));
  });

  it("never overwrites actors or clips an invalid placement into the map", () => {
    const { mutate } = fixture([actor(0, [0, 0, 0])]);
    expectError("CELL_OCCUPIED", () => mutate("place_actor", { item_id: 1, cell: [0, 0, 0] }));
    expectError("OUT_OF_BOUNDS", () => mutate("place_actor", { item_id: 1, cell: [16, 0, 0] }));
    expectError("INVALID_PARAMS", () => mutate("place_actor", { item_id: 1, cell: [0.5, 0, 0] }));
    expect(useEditorStore.getState().model!.counts().total).toBe(1);
  });

  it("rejects hidden items, suites, missing catalogs, and invalid float32 dye", () => {
    const { mutate, overrides } = fixture();
    for (const item_id of [999, 112, 113, 65535]) {
      expectError("ITEM_NOT_PLACEABLE", () => mutate("place_actor", { item_id, cell: [0, 0, 0] }));
    }
    expectError("INVALID_PARAMS", () => mutate("place_actor", {
      item_id: 1, cell: [0, 0, 0], color_linear_rgb: [Infinity, 0, 1],
    }));
    overrides.itemCatalog = null;
    expectError("CATALOG_UNAVAILABLE", () => mutate("place_actor", { item_id: 1, cell: [0, 0, 0] }));
  });

  it("does not guess missing custom parameter defaults", () => {
    const { mutate, catalog } = fixture();
    delete catalog.itemParams[7];
    expectError("CATALOG_UNAVAILABLE", () => mutate("place_actor", { item_id: 7, cell: [0, 0, 0] }));
  });

  it("selects, moves, traverses application history, and deletes real actors", () => {
    const { mutate, context } = fixture([actor(0, [1, 1, 0])]);
    mutate("select_actors", { actor_ids: [0], mode: "replace" });
    expect(context.clearSelectionPreview).toHaveBeenCalledOnce();
    expect(mutate("move_actors", { actor_ids: [0], delta: [2, 0, 0] })).toMatchObject({
      changed: true,
      actors: [{ editor_id: 0, cell: [3, 1, 0] }],
    });
    expect(mutate("undo")).toMatchObject({ changed: true, can_redo: true });
    expect(context.runHistory).toHaveBeenLastCalledWith("undo");
    expect(useEditorStore.getState().model!.actor(0)?.transform).toMatchObject({ cell: [1, 1, 0] });
    mutate("redo");
    expect(context.runHistory).toHaveBeenLastCalledWith("redo");
    expect(mutate("delete_actors", { actor_ids: [0] })).toMatchObject({
      changed: true,
      deleted_actor_ids: [0],
    });
    expect(useEditorStore.getState().model!.selection).toEqual([]);
  });

  it("returns actual clamped positions and rejects occupied movement atomically", () => {
    const { mutate } = fixture([actor(0, [14, 0, 0]), actor(1, [0, 0, 0])]);
    expect(mutate("move_actors", { actor_ids: [0], delta: [5, 0, 0] })).toMatchObject({
      actors: [{ cell: [15, 0, 0] }],
    });
    expectError("MOVE_REJECTED", () => mutate("move_actors", { actor_ids: [1], delta: [15, 0, 0] }));
    expect(useEditorStore.getState().model!.actor(1)?.transform).toMatchObject({ cell: [0, 0, 0] });
    expectError("INVALID_PARAMS", () => mutate("move_actors", { actor_ids: [1], delta: [0.5, 0, 0] }));
  });

  it("clears both selection kinds and handles no-op history without pretending to change", () => {
    const { mutate, context } = fixture();
    expect(mutate("undo")).toMatchObject({ changed: false });
    expect(context.runHistory).not.toHaveBeenCalled();
    useEditorStore.getState().setRegionBox({ min: [0, 0, 0], max: [1, 1, 1] });
    mutate("select_actors", { actor_ids: [], mode: "replace" });
    expect(useEditorStore.getState().model!.regionSelection).toBeNull();
  });

  it("bounds selection responses after adding to a large local selection", () => {
    const inputs = Array.from({ length: 300 }, (_, id) => actor(id, [id % 16, Math.floor(id / 16) % 16, 0]));
    const { mutate, adapter } = fixture(inputs);
    useEditorStore.getState().mutate((model) => model.select(inputs.map((entry) => entry.id)));
    expect(mutate("select_actors", { actor_ids: [], mode: "add" })).toMatchObject({
      selection_count: 300,
      selection_truncated: true,
    });
    const response = mutate("select_actors", { actor_ids: [], mode: "add" });
    expect(response.selection).toHaveLength(256);
    expect(adapter.handle("get_state", {})).toMatchObject({
      selection_count: 300,
      selection_truncated: true,
    });
  });

  it("reports history failures instead of false successful no-ops", () => {
    const { mutate, context, overrides } = fixture();
    overrides.canUndo = true;
    context.runHistory = () => undefined;
    expectError("HISTORY_FAILED", () => mutate("undo"));
    context.runHistory = () => { throw new MapEngineAdapterError("HISTORY_FAILED", "application failure"); };
    expectError("HISTORY_FAILED", () => mutate("undo"));
  });

  it("deletes linked partner actors as one operation and reports both IDs", () => {
    const { mutate } = fixture();
    const editor = useEditorStore.getState();
    editor.mutate((model) => model.placePair({
      main: { itemId: 112, cell: [1, 1, 0], rotationIndex: 0, color: null },
      partner: { itemId: 113, cell: [3, 1, 0], rotationIndex: 0, color: null },
    }));
    expect(mutate("delete_actors", { actor_ids: [-1] })).toMatchObject({
      changed: true,
      deleted_actor_ids: [-1, -2],
    });
    mutate("undo");
    expect(useEditorStore.getState().model!.counts().total).toBe(2);
  });
});

describe("MCP map adapter guards", () => {
  it("rejects stale snapshots after a local edit or map replacement", () => {
    const { adapter, snapshot, begin } = fixture([actor(0, [0, 0, 0])]);
    const first = snapshot();
    useEditorStore.getState().mutate((model) => model.select([0]));
    expectError("REVISION_CONFLICT", () => adapter.handle("delete_actors", {
      map_session_id: first.map_session_id,
      expected_revision: first.revision,
      actor_ids: [0],
    }));
    begin([actor(0, [0, 0, 0])]);
    expectError("STALE_SESSION", () => adapter.handle("delete_actors", {
      map_session_id: first.map_session_id,
      expected_revision: snapshot().revision,
      actor_ids: [0],
    }));
  });

  it("rejects projected and reserved actors without partially mutating a batch", () => {
    const { mutate } = fixture([actor(0, [0, 0, 0]), actor(1, [1, 1, 0], 999)]);
    const model = useEditorStore.getState().model!;
    useEditorStore.getState().mutate((current) => current.reconcileProjectedActors([{
      stableKey: "prefab:actor",
      ownerId: "prefab",
      actor: actor(20, [4, 4, 0]),
    }]));
    const projectedId = model.projectedActorId("prefab:actor")!;
    expectError("ACTOR_NOT_EDITABLE", () => mutate("move_actors", {
      actor_ids: [0, projectedId], delta: [1, 0, 0],
    }));
    expectError("ACTOR_NOT_EDITABLE", () => mutate("select_actors", { actor_ids: [1] }));
    expectError("ACTOR_NOT_FOUND", () => mutate("select_actors", { actor_ids: [1234] }));
    expect(model.actor(0)?.transform).toMatchObject({ cell: [0, 0, 0] });
    expect(model.selection).toEqual([]);
  });

  it("blocks read-only, preview, disabled, and busy states", () => {
    const { mutate, overrides } = fixture([actor(0, [0, 0, 0])]);
    overrides.readOnly = true;
    expectError("READ_ONLY", () => mutate("delete_actors", { actor_ids: [0] }));
    overrides.readOnly = false;
    overrides.preview = true;
    expectError("UNSUPPORTED_PREVIEW", () => mutate("delete_actors", { actor_ids: [0] }));
    overrides.preview = false;
    overrides.editing = false;
    expectError("EDIT_MODE_REQUIRED", () => mutate("delete_actors", { actor_ids: [0] }));
    overrides.editing = true;
    overrides.busy = true;
    expectError("EDITOR_BUSY", () => mutate("delete_actors", { actor_ids: [0] }));
    overrides.busy = false;
    overrides.phase = "saving-project";
    expectError("EDITOR_BUSY", () => mutate("delete_actors", { actor_ids: [0] }));
  });

  it("detects a silently declined store mutation", () => {
    const { mutate, context } = fixture([actor(0, [0, 0, 0])]);
    context.mutate = () => undefined;
    expectError("EDITOR_BUSY", () => mutate("delete_actors", { actor_ids: [0] }));
  });

  it("rejects unsupported action, malformed params, duplicate IDs, and oversized batches", () => {
    const { adapter, mutate } = fixture([actor(0, [0, 0, 0])]);
    expectError("UNKNOWN_ACTION", () => adapter.handle("save", {}));
    expectError("INVALID_PARAMS", () => adapter.handle("get_state", null));
    expectError("INVALID_PARAMS", () => adapter.handle("get_state", { arbitrary_script: "x" }));
    expectError("INVALID_PARAMS", () => mutate("select_actors", { actor_ids: [0, 0] }));
    expectError("INVALID_PARAMS", () => mutate("select_actors", { actor_ids: Array(257).fill(0) }));
  });
});

// item 200 accepts item 201 as a group child; item 1 accepts none.
const linkScene = () => [
  actor(0, [0, 0, 0], 200),
  actor(1, [1, 0, 0], 201),
  actor(2, [2, 0, 0], 201),
  actor(3, [3, 0, 0], 201),
  actor(4, [4, 0, 0], 200),
  actor(5, [5, 0, 0], 201),
];

function pairLink() {
  const link = useEditorStore.getState().model!.links.find((entry) => entry.kind === "pair");
  if (link?.kind !== "pair") throw new Error("Expected a pair link");
  return link;
}

describe("MCP link adapter queries", () => {
  it("lists pair, group, and orphan links in editor order with filters and paging", () => {
    const { adapter } = fixture(linkScene());
    const editor = useEditorStore.getState();
    editor.mutate((model) => model.placePair({
      main: { itemId: 112, cell: [8, 8, 0], rotationIndex: 0, color: null },
      partner: { itemId: 113, cell: [9, 8, 0], rotationIndex: 0, color: null },
    }));
    editor.mutate((model) => model.connect(0, [1, 2]));
    editor.mutate((model) => model.connect(4, [3, 5]));
    editor.mutate((model) => model.disconnect([3]));

    expect(adapter.handle("list_links", {})).toMatchObject({
      total: 3,
      offset: 0,
      limit: 100,
      links: [
        { kind: "pair", main_actor_id: -1, child_actor_ids: [-2] },
        { kind: "group", main_actor_id: 0, child_actor_ids: [1, 2] },
        { kind: "orphan", main_actor_id: null, child_actor_ids: [3, 5] },
      ],
    });
    expect(adapter.handle("list_links", { kind: "group" })).toMatchObject({
      total: 1,
      links: [{ kind: "group", main_actor_id: 0, child_actor_ids: [1, 2] }],
    });
    expect(adapter.handle("list_links", { actor_ids: [2, 4096] })).toMatchObject({
      total: 1,
      links: [{ kind: "group", main_actor_id: 0, child_actor_ids: [1, 2] }],
    });
    expect(adapter.handle("list_links", { actor_ids: [5] })).toMatchObject({
      total: 1,
      links: [{ kind: "orphan", main_actor_id: null, child_actor_ids: [3, 5] }],
    });
    expect(adapter.handle("list_links", { actor_ids: [] })).toMatchObject({ total: 0, links: [] });
    expect(adapter.handle("list_links", { offset: 1, limit: 1 })).toMatchObject({
      total: 3,
      offset: 1,
      limit: 1,
      links: [{ kind: "group", main_actor_id: 0 }],
    });
  });

  it("returns no links for an empty map and hides projected links", () => {
    const empty = fixture();
    expect(empty.adapter.handle("list_links", {})).toMatchObject({ links: [], total: 0 });

    const { adapter } = fixture(linkScene());
    useEditorStore.getState().mutate((model) => {
      model.connect(0, [1]);
      model.reconcileProjectedActors([
        { stableKey: "prefab:a", ownerId: "prefab", actor: actor(20, [10, 10, 0], 112) },
        { stableKey: "prefab:b", ownerId: "prefab", actor: actor(21, [11, 10, 0], 113) },
      ], [{ kind: "pair", mainStableKey: "prefab:a", childStableKeys: ["prefab:b"] }]);
    });
    expect(useEditorStore.getState().model!.links).toHaveLength(2);
    expect(adapter.handle("list_links", {})).toMatchObject({
      total: 1,
      links: [{ kind: "group", main_actor_id: 0, child_actor_ids: [1] }],
    });
  });

  it("rejects malformed link queries and reports a missing map", () => {
    const { adapter, overrides } = fixture(linkScene());
    expectError("INVALID_PARAMS", () => adapter.handle("list_links", { kind: "orphaned" }));
    expectError("INVALID_PARAMS", () => adapter.handle("list_links", { actor_ids: [1, 1] }));
    expectError("INVALID_PARAMS", () => adapter.handle("list_links", { actor_ids: Array(257).fill(0) }));
    expectError("INVALID_PARAMS", () => adapter.handle("list_links", { actor_ids: "1" }));
    expectError("INVALID_PARAMS", () => adapter.handle("list_links", { links: [] }));
    overrides.model = null;
    overrides.currentMap = null;
    expectError("NO_MAP", () => adapter.handle("list_links", {}));
  });
});

describe("MCP link adapter mutations", () => {
  it("connects children in the requested order and replaces existing groups", () => {
    const { mutate } = fixture(linkScene());
    expect(mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [2, 1] })).toMatchObject({
      changed: true,
      links: [{ kind: "group", main_actor_id: 0, child_actor_ids: [2, 1] }],
    });
    expect(useEditorStore.getState().model!.linkFor(1)).toMatchObject({
      kind: "group", main: 0, children: [2, 1],
    });
    // Stealing a child leaves the old group truncated, and the reply names both.
    expect(mutate("connect_actors", { main_actor_id: 4, child_actor_ids: [1] })).toMatchObject({
      changed: true,
      links: [
        { kind: "group", main_actor_id: 0, child_actor_ids: [2] },
        { kind: "group", main_actor_id: 4, child_actor_ids: [1] },
      ],
    });
    expect(useEditorStore.getState().model!.links).toMatchObject([
      { kind: "group", main: 0, children: [2] },
      { kind: "group", main: 4, children: [1] },
    ]);
  });

  it("leaves the untouched tail of a replaced group as an orphan", () => {
    const { mutate, adapter } = fixture(linkScene());
    mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [1, 2, 3, 5] });
    expect(mutate("connect_actors", { main_actor_id: 4, child_actor_ids: [2] })).toMatchObject({
      changed: true,
      links: [
        { kind: "group", main_actor_id: 0, child_actor_ids: [1] },
        { kind: "orphan", main_actor_id: null, child_actor_ids: [3, 5] },
        { kind: "group", main_actor_id: 4, child_actor_ids: [2] },
      ],
    });
    expect(adapter.handle("list_links", {})).toMatchObject({
      total: 3,
      links: [
        { kind: "group", main_actor_id: 0, child_actor_ids: [1] },
        { kind: "orphan", main_actor_id: null, child_actor_ids: [3, 5] },
        { kind: "group", main_actor_id: 4, child_actor_ids: [2] },
      ],
    });
  });

  it("does not spend history or clear redo on a connect that already holds", () => {
    const { adapter, mutate, snapshot } = fixture(linkScene());
    expect(mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [1, 2] })).toMatchObject({
      changed: true,
    });
    mutate("move_actors", { actor_ids: [0], delta: [0, 1, 0] });
    expect(mutate("undo")).toMatchObject({ changed: true });
    expect(adapter.handle("get_state", {})).toMatchObject({ can_redo: true });

    const settled = snapshot();
    expect(mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [1, 2] })).toMatchObject({
      changed: false,
      revision: settled.revision,
    });
    // The native transaction would have cleared this redo stack for no reason.
    expect(adapter.handle("get_state", {})).toMatchObject({ can_redo: true });
    expect(mutate("undo")).toMatchObject({ changed: true });
    expect(adapter.handle("list_links", {})).toMatchObject({ total: 0 });
  });

  it("rejects every invalid connect request without touching the model", () => {
    const { mutate } = fixture([...linkScene(), actor(6, [6, 0, 0], 1), actor(7, [7, 0, 0], 999)]);
    const linksBefore = useEditorStore.getState().model!.links.length;
    const idsBefore = useEditorStore.getState().model!.actor(0)!.actorId;
    expectError("INVALID_PARAMS", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [] }));
    expectError("INVALID_PARAMS", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [1, 1] }));
    expectError("INVALID_PARAMS", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [0] }));
    expectError("INVALID_PARAMS", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: Array(257).fill(1) }));
    expectError("INVALID_PARAMS", () => mutate("connect_actors", { main_actor_id: 0.5, child_actor_ids: [1] }));
    expectError("INVALID_PARAMS", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [1], mode: "x" }));
    expectError("ACTOR_NOT_FOUND", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [42] }));
    expectError("ACTOR_NOT_FOUND", () => mutate("connect_actors", { main_actor_id: 42, child_actor_ids: [1] }));
    expectError("ACTOR_NOT_EDITABLE", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [7] }));
    expectError("ITEM_NOT_CONNECTABLE", () => mutate("connect_actors", { main_actor_id: 6, child_actor_ids: [1] }));
    expectError("CHILD_ITEM_MISMATCH", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [6] }));
    expect(errorOf(() => mutate("connect_actors", { main_actor_id: 6, child_actor_ids: [1] })).details)
      .toEqual({ actor_id: 6, item_id: 1 });
    expect(errorOf(() => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [6] })).details)
      .toEqual({ actor_id: 6, item_id: 1, expected_item_id: 201 });
    expect(useEditorStore.getState().model!.links.length).toBe(linksBefore);
    expect(useEditorStore.getState().model!.actor(0)!.actorId).toBe(idsBefore);
  });

  it("refuses to rebuild a group around half of a pair", () => {
    const { mutate } = fixture(linkScene());
    useEditorStore.getState().mutate((model) => model.placePair({
      main: { itemId: 200, cell: [8, 8, 0], rotationIndex: 0, color: null },
      partner: { itemId: 201, cell: [9, 8, 0], rotationIndex: 0, color: null },
    }));
    const pair = pairLink();
    expectError("ACTOR_IN_PAIR", () => mutate("connect_actors", {
      main_actor_id: pair.main, child_actor_ids: [pair.children[0]],
    }));
    expectError("ACTOR_IN_PAIR", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [pair.children[0]] }));
    expect(errorOf(() => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [pair.children[0]] })).details)
      .toEqual({ actor_id: pair.children[0], main_actor_id: pair.main, child_actor_ids: [pair.children[0]] });
    expect(useEditorStore.getState().model!.links).toHaveLength(1);
  });

  it("disconnects pairs, keeps split tails, and accepts unlinked actors as a no-op", () => {
    const { mutate } = fixture(linkScene());
    const editor = useEditorStore.getState();
    editor.mutate((model) => model.placePair({
      main: { itemId: 112, cell: [8, 8, 0], rotationIndex: 0, color: null },
      partner: { itemId: 113, cell: [9, 8, 0], rotationIndex: 0, color: null },
    }));
    editor.mutate((model) => model.connect(0, [1, 2, 3]));
    const pair = pairLink();

    expect(mutate("disconnect_actors", { actor_ids: [pair.main] })).toMatchObject({ changed: true, links: [] });
    expect(editor.model!.actor(pair.main)).not.toBeNull();
    expect(editor.model!.actor(pair.children[0])).not.toBeNull();

    expect(mutate("disconnect_actors", { actor_ids: [2] })).toMatchObject({
      changed: true,
      links: [
        { kind: "group", main_actor_id: 0, child_actor_ids: [1] },
        { kind: "orphan", main_actor_id: null, child_actor_ids: [2, 3] },
      ],
    });
    expect(mutate("disconnect_actors", { actor_ids: [5] })).toMatchObject({ changed: false, links: [] });
    expectError("INVALID_PARAMS", () => mutate("disconnect_actors", { actor_ids: [] }));
    expectError("INVALID_PARAMS", () => mutate("disconnect_actors", { actor_ids: [1, 1] }));
    expectError("ACTOR_NOT_FOUND", () => mutate("disconnect_actors", { actor_ids: [42] }));
  });

  it("guards disconnect with the same reserved, catalog, and revision rules", () => {
    const { adapter, mutate, snapshot, overrides } = fixture([
      ...linkScene(), actor(6, [6, 0, 0], 1), actor(7, [7, 0, 0], 999),
    ]);
    mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [1, 2] });
    expectError("ACTOR_NOT_EDITABLE", () => mutate("disconnect_actors", { actor_ids: [7] }));
    const stale = snapshot();
    expect(mutate("disconnect_actors", { actor_ids: [2] })).toMatchObject({ changed: true });
    expectError("REVISION_CONFLICT", () => adapter.handle("disconnect_actors", {
      map_session_id: stale.map_session_id,
      expected_revision: stale.revision,
      actor_ids: [1],
    }));
    overrides.itemCatalog = null;
    expectError("CATALOG_UNAVAILABLE", () => mutate("connect_actors", { main_actor_id: 4, child_actor_ids: [6] }));
  });

  it("keeps connect and disconnect on the native undo stack", () => {
    const { adapter, mutate } = fixture(linkScene());
    mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [1] });
    expect(adapter.handle("list_links", {})).toMatchObject({ total: 1 });
    expect(mutate("undo")).toMatchObject({ changed: true });
    expect(adapter.handle("list_links", {})).toMatchObject({ total: 0 });
    expect(mutate("redo")).toMatchObject({ changed: true });
    expect(adapter.handle("list_links", {})).toMatchObject({
      total: 1,
      links: [{ kind: "group", main_actor_id: 0, child_actor_ids: [1] }],
    });
    expect(mutate("disconnect_actors", { actor_ids: [1] })).toMatchObject({ changed: true, links: [] });
    expect(mutate("undo")).toMatchObject({ changed: true });
    expect(adapter.handle("list_links", {})).toMatchObject({ total: 1 });
  });

  it("bumps the revision on connect and rejects stale or non-editable states", () => {
    const { adapter, mutate, snapshot, overrides } = fixture(linkScene());
    const before = snapshot();
    expect(mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [1] })).toMatchObject({
      changed: true,
      revision: before.revision + 1,
    });
    expectError("REVISION_CONFLICT", () => adapter.handle("connect_actors", {
      map_session_id: before.map_session_id,
      expected_revision: before.revision,
      main_actor_id: 0,
      child_actor_ids: [2],
    }));
    overrides.readOnly = true;
    expectError("READ_ONLY", () => mutate("disconnect_actors", { actor_ids: [1] }));
    overrides.readOnly = false;
    overrides.editing = false;
    expectError("EDIT_MODE_REQUIRED", () => mutate("connect_actors", { main_actor_id: 0, child_actor_ids: [2] }));
    expect(useEditorStore.getState().model!.linkFor(1)).toMatchObject({ kind: "group", main: 0 });
  });
});

/**
 * Item 7's pivot is the middle of its 1x1 m face and its quarter-metre
 * thickness grows towards local -X, so the numbers below are all about where
 * that box actually lands rather than where its anchor cell is.
 */
describe("MCP free transforms", () => {
  const PLATE = { item_id: 7, transform: { location_cm: [800, 800, 50] } };

  function plate(overrides: Record<string, unknown> = {}) {
    return { ...PLATE, transform: { ...PLATE.transform, ...overrides } };
  }

  it("places a plate at a fractional pivot and reports the exact pose", () => {
    const { mutate } = fixture();
    const placed = mutate("place_actor", plate({ location_cm: [812.5, 790.25, 50] })) as {
      actor: Record<string, unknown>;
    };
    expect(placed.actor).toMatchObject({
      item_id: 7,
      transform_mode: 2,
      transform: {
        location_cm: [812.5, 790.25, 50],
        scale: [1, 1, 1],
        rotation_degrees: [0, 0, 0],
      },
    });
  });

  it("places native mode-3 glass with a zero-thickness scale", () => {
    const { mutate } = fixture();
    const placed = mutate("place_actor", {
      item_id: 63,
      transform: { location_cm: [800, 800, 100], scale: [0, 1, 0] },
    }) as { actor: Record<string, unknown> };
    expect(placed.actor).toMatchObject({
      item_id: 63,
      transform_mode: 3,
      transform: { location_cm: [800, 800, 100], scale: [0, 1, 0] },
    });
  });

  it("accepts a zero-thickness plate and an arbitrary angle", () => {
    const { mutate } = fixture();
    const placed = mutate("place_actor", plate({
      location_cm: [800, 800, 150],
      scale: [0, 2, 1],
      rotation_degrees: [37.5, 12, -8],
    })) as { actor: Record<string, unknown> };
    expect(placed.actor).toMatchObject({
      transform: { scale: [0, 2, 1], rotation_degrees: [37.5, 12, -8] },
    });
  });

  it("refuses a free transform on an item that cannot store one", () => {
    const { mutate } = fixture();
    expectError("ITEM_NOT_FREELY_PLACEABLE", () => mutate("place_actor", {
      item_id: 1,
      transform: { location_cm: [800, 800, 50] },
    }));
  });

  it("refuses cell and transform together", () => {
    const { mutate } = fixture();
    expectError("INVALID_PARAMS", () => mutate("place_actor", { ...plate(), cell: [8, 8, 0] }));
    expectError("INVALID_PARAMS", () => mutate("place_actor", { ...plate(), rotation_index: 1 }));
  });

  it("measures the plate's own box, not its anchor cell", () => {
    const { mutate } = fixture();
    // Half of the face is below the floor: the cell is on the map, the plate is not.
    const error = errorOf(() => mutate("place_actor", plate({ location_cm: [800, 800, 0] })));
    expect(error.code).toBe("OUT_OF_BOUNDS");
    expect(error.details).toMatchObject({
      axes: ["z"],
      actor_bounds: { min_cm: [775, 750, -50], max_cm: [800, 850, 50] },
    });
    // 50 cm of pivot puts the same plate exactly on the floor.
    expect(mutate("place_actor", plate())).toMatchObject({ changed: true });
  });

  it("rejects a plate that is scaled past the edge of the map", () => {
    const { mutate } = fixture();
    // A 3x face is 3 m tall, so a pivot 1 m from the floor hangs 50 cm under it.
    const error = errorOf(() => mutate("place_actor", plate({ location_cm: [100, 100, 50], scale: [1, 3, 1] })));
    expect(error.code).toBe("OUT_OF_BOUNDS");
    expect(error.details).toMatchObject({ axes: ["y"] });
  });

  it("lets several plates share one cell, because a free actor claims none", () => {
    const { mutate } = fixture();
    const batch = mutate("place_actors", {
      placements: [
        plate({ location_cm: [800, 800, 50] }),
        plate({ location_cm: [800, 800, 60], rotation_degrees: [0, 45, 0] }),
      ],
    }) as { placed_actors: unknown[]; placement_errors: unknown[] };
    expect(batch.placement_errors).toEqual([]);
    expect(batch.placed_actors).toHaveLength(2);
  });

  it("reports one bad placement without dropping the good ones", () => {
    const { mutate } = fixture();
    const batch = mutate("place_actors", {
      placements: [
        plate({ location_cm: [800, 800, 0] }),
        plate({ location_cm: [800, 800, 50] }),
      ],
    }) as { placed_actors: unknown[]; placement_errors: Array<Record<string, unknown>> };
    expect(batch.placed_actors).toHaveLength(1);
    expect(batch.placement_errors).toEqual([
      expect.objectContaining({ index: 0, reason: "OUT_OF_BOUNDS" }),
    ]);
  });

  it("moves, resizes and turns a plate without disturbing the rest of its pose", () => {
    const { mutate } = fixture();
    const placed = mutate("place_actor", plate({
      location_cm: [800, 800, 200],
      rotation_degrees: [10, 20, 30],
    })) as { actor: { editor_id: number } };
    const id = placed.actor.editor_id;
    expect(mutate("update_actors", { actor_ids: [id], location_cm: [700, 900, 150] })).toMatchObject({
      actors: [{ transform: { location_cm: [700, 900, 150], scale: [1, 1, 1], rotation_degrees: [10, 20, 30] } }],
    });
    expect(mutate("update_actors", { actor_ids: [id], scale: [0, 1, 1] })).toMatchObject({
      actors: [{ transform: { scale: [0, 1, 1], rotation_degrees: [10, 20, 30] } }],
    });
    expect(mutate("update_actors", { actor_ids: [id], rotation_degrees: [0, 90, 0] })).toMatchObject({
      actors: [{ transform: { rotation_degrees: [0, 90, 0] } }],
    });
  });

  it("moves a set by a delta rather than stacking it on one point", () => {
    const { mutate } = fixture();
    const first = mutate("place_actor", plate({ location_cm: [400, 800, 50] })) as { actor: { editor_id: number } };
    const second = mutate("place_actor", plate({ location_cm: [1200, 800, 50] })) as { actor: { editor_id: number } };
    const moved = mutate("update_actors", {
      actor_ids: [first.actor.editor_id, second.actor.editor_id],
      location_delta_cm: [0, 0, 25],
    }) as { actors: Array<{ transform: { location_cm: number[] } }> };
    expect(moved.actors.map((entry) => entry.transform.location_cm))
      .toEqual([[400, 800, 75], [1200, 800, 75]]);
  });

  it("turns a plate with rotation_index instead of reporting a change it did not make", () => {
    const { mutate } = fixture();
    const placed = mutate("place_actor", plate({
      location_cm: [800, 800, 100],
      rotation_degrees: [15, 0, 0],
    })) as { actor: { editor_id: number } };
    expect(mutate("update_actors", { actor_ids: [placed.actor.editor_id], rotation_index: 1 })).toMatchObject({
      actors: [{ transform: { rotation_degrees: [15, 90, 0] } }],
    });
  });

  it("still turns a compact actor with rotation_index", () => {
    const { mutate } = fixture([actor(0, [1, 1, 0])]);
    expect(mutate("update_actors", { actor_ids: [0], rotation_index: 2 })).toMatchObject({
      actors: [{ transform: { cell: [1, 1, 0], rotation_index: 2 } }],
    });
  });

  it("refuses a free edit on actors that cannot store it, naming them", () => {
    const { mutate } = fixture([actor(0, [1, 1, 0]), actor(1, [2, 1, 0])]);
    const error = errorOf(() => mutate("update_actors", {
      actor_ids: [0, 1],
      location_cm: [800, 800, 50],
    }));
    expect(error.code).toBe("ACTOR_NOT_FREELY_PLACEABLE");
    expect(error.details).toMatchObject({ editor_ids: [0, 1], transform_modes: [1, 1] });
  });

  it("copies native mode-3 glass without changing its zero-thickness scale", () => {
    const { adapter, mutate, snapshot } = fixture();
    const placed = mutate("place_actor", {
      item_id: 63,
      transform: { location_cm: [800, 800, 100], scale: [0, 1, 0] },
    }) as { actor: { editor_id: number } };
    const { map_session_id, revision } = snapshot();
    const copied = adapter.handle("copy_actors", {
      map_session_id,
      expected_revision: revision,
      actor_ids: [placed.actor.editor_id],
      offset: [0, 0, 2],
    }) as { placed_actors: Array<Record<string, unknown>>; skipped_actors: unknown[] };
    expect(copied.skipped_actors).toEqual([]);
    expect(copied.placed_actors[0]).toMatchObject({
      transform_mode: 3,
      transform: { location_cm: [800, 800, 300], scale: [0, 1, 0] },
    });
  });

  it("copies a plate by its pivot, keeping its size and angle", () => {
    const { adapter, mutate, snapshot } = fixture();
    const placed = mutate("place_actor", plate({
      scale: [1, 2, 1],
      rotation_degrees: [0, 30, 0],
    })) as { actor: { editor_id: number } };
    const { map_session_id, revision } = snapshot();
    const copied = adapter.handle("copy_actors", {
      map_session_id,
      expected_revision: revision,
      actor_ids: [placed.actor.editor_id],
      offset: [0, 0, 3],
    }) as { placed_actors: Array<Record<string, unknown>>; skipped_actors: unknown[] };
    expect(copied.skipped_actors).toEqual([]);
    expect(copied.placed_actors[0]).toMatchObject({
      transform: { location_cm: [800, 800, 350], scale: [1, 2, 1], rotation_degrees: [0, 30, 0] },
    });
  });

  it("rings plates around a centre, turning the pivot and the facing together", () => {
    const { adapter, mutate, snapshot } = fixture();
    const placed = mutate("place_actor", plate({ location_cm: [800, 1200, 50] })) as { actor: { editor_id: number } };
    const { map_session_id, revision } = snapshot();
    const ring = adapter.handle("polar_array", {
      map_session_id,
      expected_revision: revision,
      actor_ids: [placed.actor.editor_id],
      center: [8, 8, 0],
      axis: "z",
      count: 4,
      rotate_with_angle: true,
    }) as { placed_actors: Array<{ transform: { location_cm: number[]; rotation_degrees: number[] } }> };
    // Centre in centimetres is (850, 850) and the source sits 350 cm along +Y,
    // so a quarter turn lands 350 cm along +X, then -Y, then -X.
    expect(ring.placed_actors.map((entry) => entry.transform.location_cm.map((value) => Math.round(value))))
      .toEqual([[500, 800, 50], [900, 500, 50], [1200, 900, 50]]);
    expect(ring.placed_actors.map((entry) => entry.transform.rotation_degrees[1])).toEqual([90, 180, 270]);
  });

  it("advertises which items accept a free transform and how big they are", () => {
    const { adapter } = fixture();
    const listed = adapter.handle("list_items", { limit: 100 }) as {
      items: Array<Record<string, unknown>>;
    };
    const slope = listed.items.find((entry) => entry.item_id === 7)!;
    expect(slope).toMatchObject({
      free_transform: true,
      local_extents_cm: { x: [-25, 0], y: [-50, 50], z: [-50, 50] },
    });
    expect(listed.items.find((entry) => entry.item_id === 1)).toMatchObject({ free_transform: false });
  });
});

describe("capture_view upload road", () => {
  const PNG = "data:image/png;base64,iVBORw0KGgo=";

  function withScene(adapterFixture: ReturnType<typeof fixture>) {
    const captured = vi.fn(() => ({
      data_url: PNG,
      mime_type: "image/png",
      width: 1400,
      height: 1000,
    }));
    adapterFixture.context.cameraPose = () => ({ position: [0, 0, 0], target: [0, 0, 1] });
    adapterFixture.context.placeCamera = (position, target) => ({ position, target });
    adapterFixture.context.captureView = captured;
    return captured;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns the image inline when the server sends no upload slot", () => {
    const fixtureInstance = fixture();
    withScene(fixtureInstance);
    const result = fixtureInstance.adapter.handle("capture_view", {}) as {
      image: { data_url: string };
      uploaded?: unknown;
    };
    expect(result.image.data_url).toBe(PNG);
    expect(result.uploaded).toBeUndefined();
  });

  it("POSTs the bytes and reports only metadata when a slot is offered", async () => {
    const fixtureInstance = fixture();
    withScene(fixtureInstance);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve({ ok: true, status: 200 });
    });
    const result = await (fixtureInstance.adapter.handle("capture_view", {
      upload_url: "http://127.0.0.1:8765/capture/abc",
      capture_id: "abc",
      width: 1400,
      height: 1000,
      format: "png",
    }) as Promise<{ uploaded: Record<string, unknown>; image?: unknown }>);
    expect(result.image).toBeUndefined();
    expect(result.uploaded).toMatchObject({
      capture_id: "abc",
      mime_type: "image/png",
      width: 1400,
      height: 1000,
      bytes: 8,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://127.0.0.1:8765/capture/abc");
    expect(calls[0].init.method).toBe("POST");
    expect(Array.from(calls[0].init.body as Uint8Array)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it("rejects a capture the server refuses", async () => {
    const fixtureInstance = fixture();
    withScene(fixtureInstance);
    vi.stubGlobal("fetch", () => Promise.resolve({ ok: false, status: 404 }));
    await expect(fixtureInstance.adapter.handle("capture_view", {
      upload_url: "http://127.0.0.1:8765/capture/gone",
      capture_id: "gone",
    })).rejects.toMatchObject({ code: "CAPTURE_UPLOAD_FAILED" });
  });
});
