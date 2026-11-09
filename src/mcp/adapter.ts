import type { ItemCatalogEntry } from "../api/contracts";
import { randomUuid } from "../api/randomUuid";
import {
  actorCell,
  MOSA_SETTINGS_ITEM_ID,
  placedTransform,
  offsetTransform,
  translateTransform,
  actorRotation,
  actorScale,
  type EditorActor,
  type EditorTransform,
  type NewActor,
} from "../editor/actors";
import { cellFromLocation, cellLocation, withinGrid, type Cell } from "../editor/cells";
import { linearRgb } from "../editor/linearColor";
import { linkMembers, type EditorLink, type EditorPairLink } from "../editor/links";
import type { EditorModel } from "../editor/model";
import { snapLocation, type Vector3 } from "../editor/transform";
import type { MapGrid } from "../data/mapGrid";
import { itemBuildKind } from "./itemKind";
import {
  axesOutsideGrid,
  freeTransformBoundsCm,
  gridBoundsCm,
  itemLocalExtents,
  type FreeTransform,
} from "./freeTransform";
import {
  MODEL_UPLOAD_CHUNK_BYTES,
  MODEL_UPLOAD_MAX_BYTES,
  ModelImportError,
  ModelUploads,
  decodeModelChunk,
  modelImportOptions,
  planActors,
  planModelFile,
  planSummary,
  type ImportedModel,
  type PaletteInput,
} from "./modelImport";
import { usePaintBlockStore } from "../state/paintBlockStore";
import type {
  MapEngineAdapterContext,
  MapEngineApplicationState,
  MapEngineMcpAdapter,
} from "./types";

const MAX_PAGE_SIZE = 4096;
const MAX_ACTOR_IDS = 256;
const MAX_PLACEMENTS = 4096;
/** A plate 100 m across is not a modelling decision; it is a typo. */
const MAX_FREE_SCALE = 10_000;
/** Centimetres, so the map is 12_800 across at its largest; this is slack. */
const MAX_FREE_LOCATION = 1_000_000;

export class MapEngineAdapterError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MapEngineAdapterError";
  }
}

function fail(code: string, message: string, details?: Record<string, unknown>): never {
  throw new MapEngineAdapterError(code, message, details);
}

function objectParams(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail("INVALID_PARAMS", "params must be an object.");
  }
  return value as Record<string, unknown>;
}

function fields(params: Record<string, unknown>, allowed: readonly string[]): void {
  const unexpected = Object.keys(params).find((field) => !allowed.includes(field));
  if (unexpected) fail("INVALID_PARAMS", `Unsupported parameter: ${unexpected}.`);
}

function integer(value: unknown, name: string, min?: number, max?: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)
    || (min !== undefined && value < min) || (max !== undefined && value > max)) {
    fail("INVALID_PARAMS", `${name} must be a safe integer`
      + (min === undefined ? "." : ` in the range ${min}..${max ?? "MAX_SAFE_INTEGER"}.`));
  }
  return value;
}

function vector(value: unknown, name: string): Cell {
  if (!Array.isArray(value) || value.length !== 3) {
    fail("INVALID_PARAMS", `${name} must contain three integers.`);
  }
  return value.map((axis, index) => integer(axis, `${name}[${index}]`)) as Cell;
}

/** Camera coordinates are world-space metres, so they are fractions, not cells. */
function point(value: unknown, name: string): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3
    || value.some((axis) => typeof axis !== "number" || !Number.isFinite(axis))) {
    fail("INVALID_PARAMS", `${name} must contain three finite numbers.`);
  }
  return value as [number, number, number];
}

function decimal(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    fail("INVALID_PARAMS", `${name} must be a number in the range ${min}..${max}.`);
  }
  return value;
}

function page(params: Record<string, unknown>): { offset: number; limit: number } {
  return {
    offset: integer(params.offset ?? 0, "offset", 0),
    limit: integer(params.limit ?? 100, "limit", 1, MAX_PAGE_SIZE),
  };
}

function expectedRevision(value: unknown, current: number): number {
  if (value === "latest") return current;
  return integer(value, "expected_revision", 0);
}

function placeableItem(item: ItemCatalogEntry): boolean {
  return item.id !== MOSA_SETTINGS_ITEM_ID && item.name.trim().length > 0;
}

/** Three finite numbers in a range, with the field name in the complaint. */
function triple(value: unknown, name: string, min: number, max: number): Vector3 {
  if (!Array.isArray(value) || value.length !== 3) {
    fail("INVALID_PARAMS", `${name} must contain three numbers.`);
  }
  return value.map((axis, index) => decimal(axis, `${name}[${index}]`, min, max)) as Vector3;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function boundsReport(bounds: { min: Vector3; max: Vector3 }): Record<string, unknown> {
  return {
    min_cm: bounds.min.map(round3),
    max_cm: bounds.max.map(round3),
  };
}

/**
 * A free transform, checked against the volume the map actually has.
 *
 * The anchor-cell test that a compact placement gets is not enough here: Item
 * 7's pivot is the middle of its face and its thickness grows towards local -X,
 * so a plate whose *cell* is inside the grid can still hang half of itself off
 * the edge or stand entirely underground. For items with a measured local box
 * the eight rotated corners are bounded instead, and the error names the axes
 * that overflow so the caller can correct the scale rather than guess.
 */
function checkedFreeTransform(
  location: Vector3,
  scale: Vector3,
  rotation: Vector3,
  itemId: number,
  grid: MapGrid,
  mode: 2 | 3 = 2,
): FreeTransform | Extract<EditorTransform, { mode: 3 }> {
  const snappedLocation = snapLocation(location);
  const transform: EditorTransform = mode === 2
    ? { mode: 2, location: snappedLocation, scale: [...scale], rotation: [...rotation] }
    : { mode: 3, location: snappedLocation, scale: [...scale] };
  if (mode === 3) {
    if (!withinGrid(cellFromLocation(snappedLocation), grid)) {
      fail("OUT_OF_BOUNDS", "cell is outside the map grid.");
    }
    return transform;
  }
  const freeTransform = transform as FreeTransform;
  const extents = itemLocalExtents(itemId);
  if (extents) {
    const bounds = freeTransformBoundsCm(freeTransform, extents);
    const outside = axesOutsideGrid(bounds, grid);
    if (outside.length > 0) {
      fail(
        "OUT_OF_BOUNDS",
        `the scaled actor leaves the map on ${outside.join(", ")}.`,
        { axes: outside, actor_bounds: boundsReport(bounds), map_bounds: boundsReport(gridBoundsCm(grid)) },
      );
    }
  } else if (!withinGrid(cellFromLocation(transform.location), grid)) {
    fail("OUT_OF_BOUNDS", "the actor pivot is outside the map grid.", {
      cell: [...cellFromLocation(transform.location)],
      map_bounds: { min: [0, 0, 0], max: [grid.x - 1, grid.y - 1, grid.z - 1] },
    });
  }
  return transform;
}

/** `transform` as `place_actor` and `place_actors` accept it. */
function freeTransformInput(
  value: unknown,
  itemId: number,
  grid: MapGrid,
  name: string,
  mode: 2 | 3 = 2,
): FreeTransform | Extract<EditorTransform, { mode: 3 }> {
  const spec = objectParams(value);
  fields(spec, ["location_cm", "scale", "rotation_degrees"]);
  if (spec.location_cm === undefined) {
    fail("INVALID_PARAMS", `${name}.location_cm is required.`);
  }
  const scale = spec.scale === undefined
    ? [1, 1, 1] as Vector3
    : triple(spec.scale, `${name}.scale`, 0, MAX_FREE_SCALE);
  const rotation = mode === 2 && spec.rotation_degrees !== undefined
    ? triple(spec.rotation_degrees, `${name}.rotation_degrees`, -1e6, 1e6)
    : [0, 0, 0] as Vector3;
  if (mode === 3 && spec.rotation_degrees !== undefined) {
    fail("INVALID_PARAMS", `${name}.rotation_degrees is not supported by transform mode 3.`);
  }
  return checkedFreeTransform(
    triple(spec.location_cm, `${name}.location_cm`, -MAX_FREE_LOCATION, MAX_FREE_LOCATION),
    scale,
    rotation,
    itemId,
    grid,
    mode,
  );
}

function placementActor(
  input: Record<string, unknown>,
  catalog: NonNullable<MapEngineApplicationState["itemCatalog"]>,
  model: EditorModel,
): { actor: NewActor; cell: Cell; free: boolean } {
  const itemId = integer(input.item_id, "item_id", 0, 0xffff);
  const item = catalog.byId.get(itemId);
  if (!item || !placeableItem(item) || item.connectItemId) {
    fail("ITEM_NOT_PLACEABLE", "This item cannot be placed as a standalone actor through MCP.");
  }
  if (item.transformMode !== 1 && item.transformMode !== 2 && item.transformMode !== 3) {
    fail("CATALOG_UNAVAILABLE", "This item's native transform mode is invalid.");
  }
  // A free placement states its own pose, so a cell would be a second, disagreeing
  // answer to the same question. The cell it lands in is derived, not asked for.
  const free = input.transform !== undefined;
  if (free && input.cell !== undefined) {
    fail("INVALID_PARAMS", "Pass either cell or transform, not both: a free transform already places the actor.");
  }
  if (free && input.rotation_index !== undefined) {
    fail("INVALID_PARAMS", "Pass either rotation_index or transform.rotation_degrees, not both.");
  }
  if (!free && input.cell === undefined) {
    fail("INVALID_PARAMS", "cell is required unless transform is given.");
  }
  let cell: Cell;
  let transform: EditorTransform;
  if (free) {
    if (item.transformMode !== 2 && item.transformMode !== 3) {
      fail(
        "ITEM_NOT_FREELY_PLACEABLE",
        `item ${itemId} persists transform mode ${item.transformMode}, which cannot store a scale or an arbitrary angle; place it on a cell instead.`,
        { item_id: itemId, transform_mode: item.transformMode },
      );
    }
    transform = freeTransformInput(input.transform, itemId, model.bounds, "transform", item.transformMode);
    cell = cellFromLocation(transform.location);
    // With a measured box the extent test above is the real answer, and it is
    // stricter. The derived cell is only a fallback, because rounding a pivot
    // that sits on a cell boundary can land one cell past the edge of a piece
    // that is entirely inside.
    if (!itemLocalExtents(itemId) && !withinGrid(cell, model.bounds)) {
      fail("OUT_OF_BOUNDS", "cell is outside the map grid.", { cell });
    }
  } else {
    cell = vector(input.cell, "cell");
    if (!withinGrid(cell, model.bounds)) fail("OUT_OF_BOUNDS", "cell is outside the map grid.");
    const rotationIndex = integer(input.rotation_index ?? 0, "rotation_index", 0, 3);
    transform = placedTransform(item.transformMode, cell, rotationIndex);
  }
  const itemParams = catalog.itemParams[itemId];
  if (item.customProperty.length > 0
    && (!itemParams || itemParams.length !== item.customProperty.length || !itemParams.every(Number.isFinite))) {
    fail("CATALOG_UNAVAILABLE", "This item's native default parameters are missing or invalid.");
  }
  let color: [number, number, number] = [1, 1, 1];
  if (input.color_linear_rgb !== undefined) {
    const value = input.color_linear_rgb;
    if (!Array.isArray(value) || value.length !== 3 || !value.every((channel) => typeof channel === "number")) {
      fail("INVALID_PARAMS", "color_linear_rgb must contain three finite float32 values.");
    }
    try {
      color = linearRgb(value as [number, number, number]);
    } catch {
      fail("INVALID_PARAMS", "color_linear_rgb must contain three finite float32 values.");
    }
  }
  return {
    cell,
    free,
    actor: {
      itemId, actorId: 0, color: item.colorable ? color : null, params: [...(itemParams ?? [])],
      transform,
    },
  };
}

function itemSummary(item: ItemCatalogEntry) {
  const extents = itemLocalExtents(item.id);
  return {
    item_id: item.id,
    name: item.name,
    description: item.description,
    category: item.category,
    build_kind: itemBuildKind(item),
    colorable: item.colorable,
    transform_mode: item.transformMode,
    /** True when this item can be placed at any position, size and angle. */
    free_transform: item.transformMode === 2,
    /**
     * The measured local box at scale 1, in centimetres, pivoted at the origin.
     *
     * Omitted for every item nobody has measured. When present it is what
     * `place_actor`'s transform bounds check uses, so a caller can compute the
     * location that stands the piece on the ground instead of discovering the
     * pivot by trial.
     */
    ...(extents
      ? {
        local_extents_cm: {
          x: extents.x.map((value) => value * 100),
          y: extents.y.map((value) => value * 100),
          z: extents.z.map((value) => value * 100),
        },
      }
      : {}),
    placeable: !item.connectItemId,
    connect_item_id: item.connectItemId,
    child_item_id: item.childItemId,
  };
}

function linkSummary(link: EditorLink) {
  return link.kind === "orphan"
    ? { kind: "orphan" as const, main_actor_id: null, child_actor_ids: [...link.nodes] }
    : { kind: link.kind, main_actor_id: link.main, child_actor_ids: [...link.children] };
}

function actorSummary(model: EditorModel, actor: EditorActor) {
  const transform = model.persistentTransformOf(actor);
  return {
    editor_id: actor.id,
    item_id: actor.itemId,
    cell: [...actorCell(transform)],
    transform_mode: transform.mode,
    transform: transform.mode === 1
      ? { cell: [...transform.cell], rotation_index: transform.rotationIndex }
      : transform.mode === 2
        ? {
          location_cm: [...transform.location],
          scale: [...transform.scale],
          rotation_degrees: [...transform.rotation],
        }
        : { location_cm: [...transform.location], scale: [...transform.scale] },
    color_linear_rgb: actor.color === null ? null : [...actor.color],
    selected: model.isSelected(actor.id),
    editable: !model.isProjectedActor(actor.id) && actor.itemId !== MOSA_SETTINGS_ITEM_ID,
  };
}

function selectionSummary(model: EditorModel | null) {
  return {
    selection: model?.selection.slice(0, MAX_ACTOR_IDS) ?? [],
    selection_count: model?.selectionSize ?? 0,
    selection_truncated: (model?.selectionSize ?? 0) > MAX_ACTOR_IDS,
  };
}

export function createMapEngineAdapter(context: MapEngineAdapterContext): MapEngineMcpAdapter {
  const sessionIds = new WeakMap<EditorModel, string>();
  // Partial model uploads outlive a single request: the bridge frame is 1 MiB
  // and a building model is not, so the bytes accumulate here across calls.
  const modelUploads = new ModelUploads();
  // Both clocks increase on undo/redo; domain-only history must invalidate clients too.
  const revisionOf = (state: MapEngineApplicationState): number => (
    (state.model?.revision ?? 0) + state.projectRevision
  );
  const sessionOf = (model: EditorModel): string => {
    let id = sessionIds.get(model);
    if (!id) {
      id = randomUuid();
      sessionIds.set(model, id);
    }
    return id;
  };
  const stamp = (state: MapEngineApplicationState) => ({
    map_session_id: state.model ? sessionOf(state.model) : null,
    revision: revisionOf(state),
  });
  const requireMap = (state: MapEngineApplicationState): EditorModel => {
    if (!state.model || !state.currentMap) fail("NO_MAP", "Open a map in the editor first.");
    return state.model;
  };
  const checkSnapshot = (
    state: MapEngineApplicationState,
    params: Record<string, unknown>,
    required: boolean,
  ): EditorModel => {
    const model = requireMap(state);
    if (required || params.map_session_id !== undefined) {
      if (typeof params.map_session_id !== "string" || !params.map_session_id) {
        fail("INVALID_PARAMS", "map_session_id is required.");
      }
      if (params.map_session_id !== sessionOf(model)) {
        fail("STALE_SESSION", "The active map session changed.", stamp(state));
      }
    }
    if (required || params.expected_revision !== undefined) {
      const expected = expectedRevision(params.expected_revision, revisionOf(state));
      if (expected !== revisionOf(state)) {
        fail("REVISION_CONFLICT", "The map changed; query its current state before retrying.", stamp(state));
      }
    }
    return model;
  };
  const requireWritable = (state: MapEngineApplicationState): void => {
    if (state.readOnly) fail("READ_ONLY", state.readOnlyReason ?? "The map is read-only.");
    if (state.preview) fail("UNSUPPORTED_PREVIEW", "Generated previews and prefab stages are not editable through MCP.");
    if (state.busy || state.phase !== "ready") fail("EDITOR_BUSY", "The editor is busy.");
    if (!state.editing) fail("EDIT_MODE_REQUIRED", "当前状态为只读，需要用户手动开启编辑模式。");
  };
  // View actions are not map writes: they need the scene, not a map session or
  // edit mode, so they are answered before the snapshot gate below.
  const sceneMethods = () => {
    const cameraPose = context.cameraPose;
    const placeCamera = context.placeCamera;
    const captureView = context.captureView;
    if (!cameraPose || !placeCamera || !captureView) {
      fail("SCENE_NOT_READY", "The 3D scene is not ready yet.");
    }
    return { cameraPose, placeCamera, captureView };
  };
  const idList = (value: unknown, name: string, allowEmpty = false): number[] => {
    if (!Array.isArray(value) || value.length > MAX_ACTOR_IDS || (!allowEmpty && value.length === 0)) {
      fail("INVALID_PARAMS", `${name} must contain ${allowEmpty ? "0" : "1"}..${MAX_ACTOR_IDS} IDs.`);
    }
    const ids = value.map((id, index) => integer(id, `${name}[${index}]`));
    if (new Set(ids).size !== ids.length) fail("INVALID_PARAMS", `${name} must not contain duplicates.`);
    return ids;
  };
  const uploadIdOf = (params: Record<string, unknown>): string => {
    const value = params.upload_id;
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
      fail("INVALID_PARAMS", "upload_id must be 1..128 characters of letters, digits, _ or -.");
    }
    return value;
  };
  /** Model-import failures carry their own codes; anything else is a bug. */
  const modelImportFailure = (cause: unknown): unknown => (
    cause instanceof ModelImportError ? new MapEngineAdapterError(cause.code, cause.message, cause.details) : cause
  );
  /**
   * Solve an uploaded model into a plan, keeping it under the upload's id.
   *
   * Async because the rasterizer runs in a worker. Nothing is written here, so
   * the map session and revision are recorded with the plan rather than
   * enforced now; `apply_model` re-checks the session and refuses to overwrite
   * occupied cells, which is the only way a stale plan could do harm.
   */
  const handlePlanModel = async (params: Record<string, unknown>): Promise<unknown> => {
    fields(params, ["upload_id", "options"]);
    const uploadId = uploadIdOf(params);
    const state = context.getState();
    const model = requireMap(state);
    if (!state.itemCatalog) fail("CATALOG_UNAVAILABLE", "The editor item catalog is not loaded.");
    const options = modelImportOptions(objectParams(params.options ?? {}));
    const optionsKey = JSON.stringify(options);
    const reused = modelUploads.planIfAny(uploadId, optionsKey);
    if (reused) {
      // A solve that outlived the request timeout is answered here instead of
      // being run a second time.
      return {
        ...stamp(context.getState()),
        upload_id: uploadId,
        chunk_bytes: MODEL_UPLOAD_CHUNK_BYTES,
        plan: planSummary(reused.plan),
        reused: true,
      };
    }
    const source = (() => {
      try {
        return modelUploads.bytes(uploadId);
      } catch (cause) {
        throw modelImportFailure(cause);
      }
    })();
    const input: PaletteInput = {
      catalog: state.itemCatalog,
      surfaceOf: (itemId) => usePaintBlockStore.getState().surfaceFor(itemId),
    };
    let imported: ImportedModel;
    try {
      imported = await planModelFile(source.name, source.bytes, options, {
        catalog: input.catalog,
        surfaceOf: input.surfaceOf,
        grid: model.bounds,
        workerFactory: context.modelSolver,
      });
    } catch (cause) {
      throw modelImportFailure(cause);
    }
    const after = context.getState();
    if (after.model !== model) fail("STALE_SESSION", "The active map session changed.", stamp(after));
    modelUploads.retain(uploadId, {
      plan: imported.plan,
      mapSessionId: sessionOf(model),
      revision: revisionOf(after),
      origin: options.origin,
      optionsKey,
    });
    return {
      ...stamp(after),
      upload_id: uploadId,
      chunk_bytes: MODEL_UPLOAD_CHUNK_BYTES,
      plan: imported.summary,
    };
  };
  // Existence first, then editability, so a missing id is never reported as a
  // reserved one. Both passes are over at most MAX_ACTOR_IDS + 1 members.
  const requireActors = (model: EditorModel, ids: readonly number[]): void => {
    for (const id of ids) {
      if (!model.actor(id)) fail("ACTOR_NOT_FOUND", `Actor ${id} does not exist.`);
    }
    for (const id of ids) {
      if (model.isProjectedActor(id) || model.actor(id)!.itemId === MOSA_SETTINGS_ITEM_ID) {
        fail("ACTOR_NOT_EDITABLE", `Actor ${id} is reserved or projected.`);
      }
    }
  };
  const actorIds = (
    model: EditorModel,
    value: unknown,
    allowEmpty = false,
  ): number[] => {
    const ids = idList(value, "actor_ids", allowEmpty);
    requireActors(model, ids);
    return ids;
  };
  // `model.links` includes prefab/preview projections; only persisted links belong in MCP results.
  const persistentLinks = (model: EditorModel): readonly EditorLink[] => model.links
    .filter((link) => !linkMembers(link).some((id) => model.isProjectedActor(id)));
  const linkSummaries = (model: EditorModel, members?: ReadonlySet<number>) => persistentLinks(model)
    .filter((link) => members === undefined || linkMembers(link).some((id) => members.has(id)))
    .map(linkSummary);
  /**
   * `ids` plus every actor already linked to them.
   *
   * A mutation that moves a member out of a group leaves the untouched tail
   * behind as an orphan segment, and that tail names nobody in `ids`. Reporting
   * it is what lets the caller see the whole consequence of one edit.
   */
  const touchedMembers = (model: EditorModel, ids: readonly number[]): Set<number> => {
    const members = new Set(ids);
    for (const link of persistentLinks(model)) {
      const linkIds = linkMembers(link);
      if (!linkIds.some((id) => members.has(id))) continue;
      for (const id of linkIds) members.add(id);
    }
    return members;
  };
  // Indexed once: the pair guard below asks about a main plus up to MAX_ACTOR_IDS children.
  const pairByMember = (model: EditorModel): Map<number, EditorPairLink> => {
    const pairs = new Map<number, EditorPairLink>();
    for (const link of persistentLinks(model)) {
      if (link.kind !== "pair") continue;
      for (const id of linkMembers(link)) pairs.set(id, link);
    }
    return pairs;
  };
  const sameGroup = (link: EditorLink | null, main: number, children: readonly number[]): boolean =>
    link?.kind === "group" && link.main === main
    && link.children.length === children.length
    && link.children.every((id, index) => id === children[index]);
  return {
    handle(action, value) {
      const params = objectParams(value);
      const state = context.getState();
      if (action === "get_state") {
        fields(params, []);
        const model = state.model;
        return {
          ...stamp(state),
          map: state.currentMap ? {
            id: state.currentMap.id,
            name: state.currentMap.name,
          } : null,
          phase: state.phase,
          dirty: state.dirty,
          can_undo: state.canUndo,
          can_redo: state.canRedo,
          undo_label: state.undoLabel,
          redo_label: state.redoLabel,
          ...selectionSummary(model),
          busy: state.busy || state.phase !== "ready",
          // The host names the reasons it actually knows about (saving, pasting,
          // an in-flight prefab placement), so a caller can tell "wait for the save"
          // from "ask the user to leave a dialog"; the rest is derived here.
          busy_reasons: [
            ...(state.busy ? ["editor_busy"] : []),
            ...(state.phase !== "ready" ? [state.phase] : []),
            ...state.busyReasons,
            ...(!state.editing ? ["edit_mode_required"] : []),
            ...(state.requiresCoordinatedTraversal ? ["requiresCoordinatedTraversal"] : []),
          ],
          drag_active: state.dragActive,
          history_jump_available: state.historyJumpAvailable,
          requires_coordinated_traversal: state.requiresCoordinatedTraversal,
          read_only: state.readOnly,
          read_only_reason: state.readOnlyReason,
          editing: state.editing,
          tool: state.tool,
          preview: state.preview,
          grid: model ? { ...model.bounds } : null,
          persistent_actor_count: model?.counts().total ?? 0,
        };
      }
      if (action === "get_camera") {
        fields(params, []);
        return { camera: sceneMethods().cameraPose() };
      }
      if (action === "set_camera") {
        fields(params, ["position", "target"]);
        const scene = sceneMethods();
        const position = point(params.position, "position");
        const target = point(params.target, "target");
        scene.placeCamera(position, target);
        return { camera: { position, target } };
      }
      if (action === "capture_view") {
        fields(params, [
          "position", "target", "width", "height", "format", "quality",
          "upload_url", "capture_id",
        ]);
        const scene = sceneMethods();
        const hasPosition = params.position !== undefined;
        const hasTarget = params.target !== undefined;
        if (hasPosition !== hasTarget) {
          fail("INVALID_PARAMS", "position and target must be provided together.");
        }
        if (hasPosition) {
          scene.placeCamera(point(params.position, "position"), point(params.target, "target"));
        }
        // The caps used to be set by the 1 MiB bridge frame.  The image now
        // travels over HTTP, so they only have to stay inside what the renderer
        // will allocate.
        const width = params.width === undefined ? 960 : integer(params.width, "width", 64, 2560);
        const height = params.height === undefined ? 540 : integer(params.height, "height", 64, 2000);
        if (params.format !== undefined && params.format !== "jpeg" && params.format !== "png") {
          fail("INVALID_PARAMS", "format must be jpeg or png.");
        }
        const quality = params.quality === undefined
          ? 0.72
          : decimal(params.quality, "quality", 0.1, 1);
        const image = scene.captureView({
          width,
          height,
          format: params.format === "png" ? "png" : "jpeg",
          quality,
        });
        if (params.upload_url === undefined) {
          return {
            camera: scene.cameraPose(),
            image: {
              data_url: image.data_url,
              mime_type: image.mime_type,
              width: image.width,
              height: image.height,
            },
          };
        }
        // The frame is capped at 1 MiB, so the bytes go over HTTP instead of
        // back through the bridge.  The server holds a one-time slot for them.
        if (typeof params.upload_url !== "string" || !params.upload_url) {
          fail("INVALID_PARAMS", "upload_url must be a non-empty string.");
        }
        if (typeof params.capture_id !== "string" || !params.capture_id) {
          fail("INVALID_PARAMS", "capture_id must be a non-empty string.");
        }
        const uploadUrl = params.upload_url;
        const captureId = params.capture_id;
        return (async () => {
          // atob rather than fetch(data_url): no CSP interaction, and no second
          // copy of a multi-megabyte string through the network stack.
          const separator = image.data_url.indexOf(",");
          if (separator < 0) fail("CAPTURE_FAILED", "The capture came back without a payload.");
          const binary = atob(image.data_url.slice(separator + 1));
          const bytes = new Uint8Array(binary.length);
          for (let index = 0; index < binary.length; index += 1) {
            bytes[index] = binary.charCodeAt(index);
          }
          const response = await fetch(uploadUrl, {
            method: "POST",
            headers: { "content-type": image.mime_type },
            body: bytes,
          });
          if (!response.ok) {
            fail(
              "CAPTURE_UPLOAD_FAILED",
              `The server rejected the capture upload with ${response.status}.`,
              { status: response.status },
            );
          }
          return {
            camera: scene.cameraPose(),
            uploaded: {
              capture_id: captureId,
              mime_type: image.mime_type,
              width: image.width,
              height: image.height,
              bytes: bytes.length,
            },
          };
        })();
      }
      if (action === "list_items") {
        fields(params, ["query", "offset", "limit"]);
        const { offset, limit } = page(params);
        if (params.query !== undefined && (typeof params.query !== "string" || params.query.length > 200)) {
          fail("INVALID_PARAMS", "query must be a string of at most 200 characters.");
        }
        if (!state.itemCatalog) fail("CATALOG_UNAVAILABLE", "The editor item catalog is not loaded.");
        const query = (params.query as string | undefined)?.trim().toLocaleLowerCase() ?? "";
        const items = [...state.itemCatalog.byId.values()]
          .filter(placeableItem)
          .filter((item) => !query || `${item.id} ${item.name} ${item.description} ${item.category}`
            .toLocaleLowerCase().includes(query))
          .sort((left, right) => left.order - right.order || left.id - right.id);
        return {
          ...stamp(state),
          items: items.slice(offset, offset + limit).map(itemSummary),
          offset,
          limit,
          total: items.length,
        };
      }
      if (action === "list_actors") {
        fields(params, ["item_id", "selected_only", "cell_box", "offset", "limit", "expected_revision", "map_session_id"]);
        const model = checkSnapshot(state, params, false);
        const { offset, limit } = page(params);
        const itemId = params.item_id === undefined ? null : integer(params.item_id, "item_id", 0, 0xffff);
        if (params.selected_only !== undefined && typeof params.selected_only !== "boolean") {
          fail("INVALID_PARAMS", "selected_only must be a boolean.");
        }
        const cellBox = params.cell_box === undefined ? null : objectParams(params.cell_box);
        if (cellBox && (!Array.isArray(cellBox.min) || !Array.isArray(cellBox.max))) {
          fail("INVALID_PARAMS", "cell_box must contain min and max cell vectors.");
        }
        const minCell = cellBox ? vector(cellBox.min, "cell_box.min") : null;
        const maxCell = cellBox ? vector(cellBox.max, "cell_box.max") : null;
        const actors = model.actors()
          .filter((actor) => {
            const cell = actorCell(model.persistentTransformOf(actor));
            return (itemId === null || actor.itemId === itemId)
              && (!params.selected_only || model.isSelected(actor.id))
              && (!minCell || !maxCell || cell.every((axis, i) => minCell[i] <= axis && axis <= maxCell[i]));
          });
        return {
          ...stamp(state),
          actors: actors.slice(offset, offset + limit).map((actor) => actorSummary(model, actor)),
          offset,
          limit,
          total: actors.length,
        };
      }
      if (action === "list_links") {
        fields(params, ["actor_ids", "kind", "offset", "limit", "expected_revision", "map_session_id"]);
        const model = checkSnapshot(state, params, false);
        const { offset, limit } = page(params);
        const kind = params.kind;
        if (kind !== undefined && kind !== "pair" && kind !== "group" && kind !== "orphan") {
          fail("INVALID_PARAMS", "kind must be pair, group, or orphan.");
        }
        const members = params.actor_ids === undefined
          ? null
          : new Set(idList(params.actor_ids, "actor_ids", true));
        const links = persistentLinks(model)
          .filter((link) => kind === undefined || link.kind === kind)
          .filter((link) => members === null || linkMembers(link).some((id) => members.has(id)));
        return {
          ...stamp(state),
          links: links.slice(offset, offset + limit).map(linkSummary),
          offset,
          limit,
          total: links.length,
        };
      }
      if (action === "upload_model") {
        fields(params, ["upload_id", "name", "offset", "data_base64", "byte_length"]);
        if (typeof params.data_base64 !== "string") fail("INVALID_PARAMS", "data_base64 is required.");
        if (params.name !== undefined && typeof params.name !== "string") fail("INVALID_PARAMS", "name must be a string.");
        const offset = integer(params.offset ?? 0, "offset", 0, MODEL_UPLOAD_MAX_BYTES);
        const byteLength = params.byte_length === undefined
          ? null
          : integer(params.byte_length, "byte_length", 1, MODEL_UPLOAD_MAX_BYTES);
        try {
          return modelUploads.append(
            typeof params.upload_id === "string" ? params.upload_id : null,
            typeof params.name === "string" ? params.name : null,
            offset,
            decodeModelChunk(params.data_base64),
            byteLength,
          );
        } catch (cause) {
          throw modelImportFailure(cause);
        }
      }
      if (action === "discard_model") {
        fields(params, ["upload_id"]);
        const uploadId = uploadIdOf(params);
        return { upload_id: uploadId, released: modelUploads.release(uploadId), held: modelUploads.ids() };
      }
      if (action === "plan_model") {
        // Answered before the write gate: planning reads the map's grid and
        // catalogue but writes nothing, and it may take longer than the
        // bridge's request timeout, which a caller recovers from by asking
        // again with the same upload_id.
        return handlePlanModel(params);
      }
      const actionFields: Record<string, readonly string[]> = {
        apply_model: ["upload_id", "overwrite"],
        create_scene_object: ["name", "actor_ids"],
        delete_scene_object: ["object_id"],
        select_actors: ["actor_ids", "mode"],
        update_actors: [
          "actor_ids", "color_linear_rgb", "rotation_index", "params", "item_id",
          "location_cm", "location_delta_cm", "scale", "rotation_degrees",
        ],
        copy_actors: ["actor_ids", "offset"],
        polar_array: ["actor_ids", "center", "axis", "count", "rotate_with_angle"],
        place_actor: ["item_id", "cell", "rotation_index", "color_linear_rgb", "transform"],
        place_actors: ["placements"],
        move_actors: ["actor_ids", "delta"],
        delete_actors: ["actor_ids"],
        connect_actors: ["main_actor_id", "child_actor_ids"],
        disconnect_actors: ["actor_ids"],
        undo: [],
        redo: [],
      };
      if (!Object.hasOwn(actionFields, action)) fail("UNKNOWN_ACTION", `Unsupported action: ${action}.`);
      fields(params, ["map_session_id", "expected_revision", ...actionFields[action]]);
      const model = checkSnapshot(state, params, true);
      requireWritable(state);
      // EditorModel is mutable, so retain the numeric revision before invoking it.
      const beforeRevision = revisionOf(state);
      const mutate = (run: (current: EditorModel) => unknown): void => {
        let invoked = false;
        context.mutate((current) => {
          if (current !== model) fail("STALE_SESSION", "The active map session changed.");
          invoked = true;
          run(current);
        });
        if (!invoked) fail("EDITOR_BUSY", "The editor did not accept the operation.");
      };
      const finish = (result: Record<string, unknown>) => {
        const current = context.getState();
        if (current.model !== model) fail("STALE_SESSION", "The active map session changed.", stamp(current));
        return { ...stamp(current), ...result, changed: revisionOf(current) !== beforeRevision };
      };

      if (action === "create_scene_object") {
        if (!state.project || !context.projectCreateSceneObject) fail("PROJECT_UNAVAILABLE", "The project editor is not available.");
        if (typeof params.name !== "string" || params.name.trim().length === 0 || params.name.length > 200) {
          fail("INVALID_PARAMS", "name must be a non-empty string of at most 200 characters.");
        }
        const ids = actorIds(model, params.actor_ids);
        const objectId = context.projectCreateSceneObject(params.name, ids);
        return finish({ object_id: objectId, actor_ids: ids });
      }
      if (action === "delete_scene_object") {
        if (!state.project || !context.projectDeleteSceneObject) fail("PROJECT_UNAVAILABLE", "The project editor is not available.");
        if (typeof params.object_id !== "string" || params.object_id.length === 0) fail("INVALID_PARAMS", "object_id is required.");
        context.projectDeleteSceneObject(params.object_id);
        return finish({ object_id: params.object_id });
      }
      if (action === "select_actors") {
        const ids = actorIds(model, params.actor_ids, true);
        const mode = params.mode ?? "replace";
        if (mode !== "replace" && mode !== "add" && mode !== "toggle") {
          fail("INVALID_PARAMS", "mode must be replace, add, or toggle.");
        }
        context.clearSelectionPreview();
        mutate((current) => {
          if (ids.length === 0 && mode === "replace") current.clearSelection();
          else current.select(ids, mode);
        });
        return finish(selectionSummary(model));
      }
      if (action === "copy_actors" || action === "polar_array") {
        const ids = actorIds(model, params.actor_ids);
        const catalog = state.itemCatalog;
        if (!catalog) fail("CATALOG_UNAVAILABLE", "The editor item catalog is not loaded.");
        const copyOf = (source: EditorActor, transform: EditorTransform): NewActor => ({
          itemId: source.itemId,
          actorId: 0,
          color: source.color ? [...source.color] : null,
          params: [...source.params],
          transform,
        });
        let plans: Array<{ source: number; actor: NewActor }> = [];
        if (action === "copy_actors") {
          const delta = vector(params.offset, "offset");
          if (delta.every((axis) => axis === 0)) fail("INVALID_PARAMS", "offset must move the copies.");
          plans = ids.flatMap((id) => {
            const source = model.actor(id)!;
            const transform = model.persistentTransformOf(source);
            const item = catalog.byId.get(source.itemId);
            if (!item) fail("CATALOG_UNAVAILABLE", `Item ${source.itemId} is missing from the catalog.`);
            // A free transform carries its own scale and angle, so a copy only
            // has to move: rebuilding it from a cell would silently reset both.
            if (transform.mode !== 1) {
              return [{ source: id, actor: copyOf(source, translateTransform(transform, delta)) }];
            }
            const cell = actorCell(transform).map((axis, i) => axis + delta[i]) as Cell;
            return [{ source: id, actor: copyOf(source, placedTransform(transform.mode, cell, transform.rotationIndex)) }];
          });
        } else {
          const center = vector(params.center, "center");
          const axis = params.axis;
          if (axis !== "x" && axis !== "y" && axis !== "z") fail("INVALID_PARAMS", "axis must be x, y, or z.");
          const count = integer(params.count, "count", 2, 256);
          if (typeof params.rotate_with_angle !== "boolean") fail("INVALID_PARAMS", "rotate_with_angle must be a boolean.");
          const plane = axis === "x" ? [1, 2] : axis === "y" ? [0, 2] : [0, 1];
          const pivot = cellLocation(center);
          for (const id of ids) {
            const source = model.actor(id)!;
            const transform = model.persistentTransformOf(source);
            const item = catalog.byId.get(source.itemId);
            if (!item) fail("CATALOG_UNAVAILABLE", `Item ${source.itemId} is missing from the catalog.`);
            const origin = actorCell(transform);
            for (let index = 1; index < count; index += 1) {
              const angle = Math.PI * 2 * index / count;
              const a = plane[0]; const b = plane[1];
              if (transform.mode === 1) {
                const cell = [...origin];
                const dx = origin[a] - center[a]; const dy = origin[b] - center[b];
                cell[a] = Math.round(center[a] + dx * Math.cos(angle) - dy * Math.sin(angle));
                cell[b] = Math.round(center[b] + dx * Math.sin(angle) + dy * Math.cos(angle));
                plans.push({ source: id, actor: copyOf(source, placedTransform(transform.mode, cell as Cell, (transform.rotationIndex + (params.rotate_with_angle ? Math.round(index * 4 / count) : 0)) & 3)) });
                continue;
              }
              // A free actor keeps its centimetre pivot and its tilt; the ring
              // turns the pivot in the plane and, asked to, adds the same turn
              // to yaw, which is the one axis a plate's facing lives on.
              const location: Vector3 = [...transform.location];
              const dx = transform.location[a] - pivot[a];
              const dy = transform.location[b] - pivot[b];
              location[a] = pivot[a] + dx * Math.cos(angle) - dy * Math.sin(angle);
              location[b] = pivot[b] + dx * Math.sin(angle) + dy * Math.cos(angle);
              const rotation: Vector3 = [...actorRotation(transform)];
              if (params.rotate_with_angle) rotation[1] = (rotation[1] + angle * 180 / Math.PI) % 360;
              plans.push({
                source: id,
                actor: copyOf(source, checkedFreeTransform(location, actorScale(transform), rotation, source.itemId, model.bounds)),
              });
            }
          }
        }
        const movingIds = new Set(ids);
        const plannedCells = new Set<string>();
        for (const { actor } of plans) {
          const cell = actorCell(actor.transform);
          if (actor.transform.mode === 1) {
            if (!withinGrid(cell, model.bounds)) fail("OUT_OF_BOUNDS", "a planned actor is outside the map grid.", { cell });
            const key = cell.join(",");
            if (plannedCells.has(key)) fail("DUPLICATE_CELL", "planned actors target the same cell.", { cell });
            plannedCells.add(key);
            const occupants = model.idsInCells([cell]).filter((id) => !movingIds.has(id));
            if (occupants.length > 0) fail("CELL_OCCUPIED", "a planned actor targets an occupied cell.", { cell, occupants });
          } else {
            checkedFreeTransform(actor.transform.location, actorScale(actor.transform), actorRotation(actor.transform), actor.itemId, model.bounds);
          }
        }
        if (plans.length === 0) {
          return finish({
            operation: { kind: action, source_count: ids.length, requested_count: 0, placed_count: 0, skipped_count: ids.length },
            placed_actors: [],
            skipped_actors: ids.map((id) => ({ editor_id: id, reason: "ACTOR_NOT_DUPLICABLE", message: "This actor has no placement to duplicate." })),
            placement_errors: [],
          });
        }
        if (action === "polar_array" && plans.length + ids.length > MAX_PLACEMENTS) fail("BATCH_TOO_LARGE", `array exceeds ${MAX_PLACEMENTS} placements.`);
        if (plans.length > MAX_PLACEMENTS) fail("BATCH_TOO_LARGE", `copies exceed ${MAX_PLACEMENTS} actors.`);
        const before = revisionOf(state);
        let newIds: number[] = [];
        mutate((current) => {
          current.beginGroup(action === "copy_actors" ? "复制物件" : "极坐标阵列");
          newIds = current.placeAll(plans.map(({ actor }) => actor), action === "copy_actors" ? "复制物件" : "极坐标阵列");
          current.endGroup();
        });
        const placed = newIds.map((id, index) => ({ source_actor_id: plans[index].source, ...actorSummary(model, model.actor(id)!) }));
        return finish({
          placed_actors: placed,
          skipped_actors: [],
          placement_errors: [],
          operation: { kind: action, source_count: ids.length, requested_count: plans.length, placed_count: placed.length, skipped_count: 0 },
          changed: revisionOf(context.getState()) !== before,
        });
      }
      if (action === "update_actors") {
        const ids = actorIds(model, params.actor_ids);
        const changes: {
          color?: [number, number, number];
          rotationIndex?: number;
          params?: number[];
          itemId?: number;
          transform?: (actor: EditorActor) => EditorTransform | null;
        } = {};
        if (params.color_linear_rgb !== undefined) {
          const raw = params.color_linear_rgb;
          if (!Array.isArray(raw) || raw.length !== 3 || !raw.every((channel) => typeof channel === "number")) {
            fail("INVALID_PARAMS", "color_linear_rgb must contain three finite float32 values.");
          }
          try { changes.color = linearRgb(raw as [number, number, number]); }
          catch { fail("INVALID_PARAMS", "color_linear_rgb must contain three finite float32 values."); }
        }
        if (params.rotation_index !== undefined) changes.rotationIndex = integer(params.rotation_index, "rotation_index", 0, 3);
        if (params.item_id !== undefined) changes.itemId = integer(params.item_id, "item_id", 0, 0xffff);
        if (params.params !== undefined) {
          if (!Array.isArray(params.params) || !params.params.every((value) => typeof value === "number" && Number.isFinite(value))) {
            fail("INVALID_PARAMS", "params must contain finite numbers.");
          }
          changes.params = params.params as number[];
        }
        const wantsFree = params.location_cm !== undefined
          || params.location_delta_cm !== undefined
          || params.scale !== undefined
          || params.rotation_degrees !== undefined;
        if (wantsFree) {
          if (params.rotation_index !== undefined) {
            fail("INVALID_PARAMS", "Pass either rotation_index or rotation_degrees, not both.");
          }
          const location = params.location_cm === undefined
            ? null
            : triple(params.location_cm, "location_cm", -MAX_FREE_LOCATION, MAX_FREE_LOCATION);
          const delta = params.location_delta_cm === undefined
            ? null
            : triple(params.location_delta_cm, "location_delta_cm", -MAX_FREE_LOCATION, MAX_FREE_LOCATION);
          if (location !== null && delta !== null) {
            fail("INVALID_PARAMS", "Pass either location_cm or location_delta_cm, not both.");
          }
          const scale = params.scale === undefined ? null : triple(params.scale, "scale", 0, MAX_FREE_SCALE);
          const rotation = params.rotation_degrees === undefined
            ? null
            : triple(params.rotation_degrees, "rotation_degrees", -1e6, 1e6);
          const fixed = ids.filter((id) => {
            const mode = model.persistentTransformOf(model.actor(id)!).mode;
            return mode !== 2 && mode !== 3;
          });
          if (fixed.length > 0) {
            fail(
              "ACTOR_NOT_FREELY_PLACEABLE",
              "These actors persist a transform mode that cannot store a scale or an arbitrary angle; place them on a cell instead.",
              { editor_ids: fixed, transform_modes: fixed.map((id) => model.persistentTransformOf(model.actor(id)!).mode) },
            );
          }
          const mode3 = ids.filter((id) => model.persistentTransformOf(model.actor(id)!).mode === 3);
          if (rotation !== null && mode3.length > 0) {
            fail(
              "INVALID_PARAMS",
              "rotation_degrees is not supported by transform mode 3.",
              { editor_ids: mode3, transform_modes: mode3.map(() => 3) },
            );
          }
          const grid = model.bounds;
          changes.transform = (actor) => {
            const current = model.persistentTransformOf(actor);
            if (current.mode !== 2 && current.mode !== 3) return null;
            const itemId = changes.itemId ?? actor.itemId;
            const nextLocation: Vector3 = location
              ?? (delta
                ? [current.location[0] + delta[0], current.location[1] + delta[1], current.location[2] + delta[2]]
                : [...current.location]);
            if (current.mode === 3) {
              return checkedFreeTransform(nextLocation, scale ?? current.scale, [0, 0, 0], itemId, grid, 3);
            }
            return checkedFreeTransform(nextLocation, scale ?? current.scale, rotation ?? current.rotation, itemId, grid, 2);
          };
        }
        if (Object.keys(changes).length === 0) fail("INVALID_PARAMS", "At least one actor property must be provided.");
        if (changes.itemId !== undefined && changes.itemId === MOSA_SETTINGS_ITEM_ID) fail("ACTOR_NOT_EDITABLE", "Item 999 is reserved.");
        mutate((current) => current.updateActors(ids, changes));
        return finish({ actors: ids.map((id) => actorSummary(model, model.actor(id)!)) });
      }
      if (action === "apply_model") {
        const uploadId = uploadIdOf(params);
        if (params.overwrite !== undefined && typeof params.overwrite !== "boolean") {
          fail("INVALID_PARAMS", "overwrite must be a boolean.");
        }
        const retained = (() => {
          try {
            return modelUploads.plan(uploadId);
          } catch (cause) {
            throw modelImportFailure(cause);
          }
        })();
        if (retained.mapSessionId !== sessionOf(model)) {
          fail("STALE_SESSION", "This plan was solved against a different map.", { upload_id: uploadId });
        }
        let actors: NewActor[];
        try {
          actors = planActors(retained.plan);
        } catch (cause) {
          throw modelImportFailure(cause);
        }
        // `placeAll` replaces whatever sits in a mode-1 block's cell, which is
        // right for a fill and wrong for an import: dropping a model onto an
        // existing building would delete it a cell at a time. Refuse instead,
        // and say how much of it collides.
        if (params.overwrite !== true) {
          const blocked = actors.filter((actor) => actor.transform.mode === 1
            && model.occupantAt(actor.transform.cell) !== null);
          if (blocked.length > 0) {
            fail(
              "CELL_OCCUPIED",
              `${blocked.length} of ${actors.length} blocks would overwrite an existing actor. Pass overwrite to replace them, or plan again at a different origin.`,
              {
                occupied_blocks: blocked.length,
                planned_blocks: actors.length,
                sample_cells: blocked.slice(0, 16).map((actor) => actor.transform.mode === 1 ? [...actor.transform.cell] : []),
              },
            );
          }
        }
        let ids: number[] = [];
        mutate((current) => { ids = current.placeAll(actors, `导入模型 ${actors.length} 个方块`); });
        modelUploads.release(uploadId);
        return finish({
          placed_count: ids.length,
          planned_blocks: actors.length,
          planned_revision: retained.revision,
          plan: planSummary(retained.plan),
        });
      }
      if (action === "place_actor") {
        const catalog = state.itemCatalog;
        if (!catalog) fail("CATALOG_UNAVAILABLE", "The editor item catalog is not loaded.");
        const { actor, cell, free } = placementActor(params, catalog, model);
        // A free actor does not claim its cell, and overlapping plates are the
        // point of modelling with them, so only grid placements can collide.
        const occupants = free ? [] : model.idsInCells([cell]);
        if (occupants.length > 0) {
          fail("CELL_OCCUPIED", "cell already contains an actor.", {
            cell: [...cell],
            occupants: occupants.map((id) => {
              const current = model.actor(id)!;
              return { editor_id: current.id, item_id: current.itemId, color_linear_rgb: current.color === null ? null : [...current.color] };
            }),
          });
        }
        let ids: number[] = [];
        mutate((current) => { ids = current.placeAll([actor], "放置"); });
        return finish({ actor: ids.length > 0 ? actorSummary(model, model.actor(ids[0])!) : null });
      }
      if (action === "place_actors") {
        if (!Array.isArray(params.placements)) fail("INVALID_PARAMS", "placements must be an array.");
        if (params.placements.length > MAX_PLACEMENTS) fail("BATCH_TOO_LARGE", `placements must contain at most ${MAX_PLACEMENTS} entries.`);
        const catalog = state.itemCatalog;
        if (!catalog) fail("CATALOG_UNAVAILABLE", "The editor item catalog is not loaded.");
        const valid: Array<{ index: number; cell: Cell; actor: NewActor; free: boolean }> = [];
        const placementErrors: Array<{ index: number; reason: string; message: string; details?: Record<string, unknown> }> = [];
        const seen = new Set<string>();
        for (const [index, placement] of params.placements.entries()) {
          try {
            const input = objectParams(placement);
            fields(input, ["item_id", "cell", "rotation_index", "color_linear_rgb", "transform"]);
            const built = placementActor(input, catalog, model);
            // Free placements are addressed by their own transform, so two of
            // them may share a cell without being the same placement twice.
            if (!built.free) {
              const key = built.cell.join(",");
              if (seen.has(key)) throw new MapEngineAdapterError("DUPLICATE_CELL", "A placement already targets this cell.");
              seen.add(key);
            }
            valid.push({ index, ...built });
          } catch (cause) {
            const error = cause instanceof MapEngineAdapterError
              ? { code: cause.code, message: cause.message, ...(cause.details ? { details: cause.details } : {}) }
              : { code: "INVALID_PARAMS", message: cause instanceof Error ? cause.message : "Invalid placement." };
            placementErrors.push({ index, reason: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) });
          }
        }
        const allCells = valid.filter(({ free }) => !free).map(({ cell }) => cell);
        // Preflight occupancy because placeAll skips occupied puts; without this, returned IDs can shift onto later placements.
        const occupiedIds = allCells.length > 0 ? model.idsInCells(allCells) : [];
        const occupiedByCell = new Map<string, number[]>();
        for (const id of occupiedIds) {
          const occupiedActor = model.actor(id)!;
          const key = actorCell(model.persistentTransformOf(occupiedActor)).join(",");
          const ids = occupiedByCell.get(key) ?? [];
          ids.push(id);
          occupiedByCell.set(key, ids);
        }
        const available: Array<{ index: number; actor: NewActor }> = [];
        for (const placement of valid) {
          const occupants = placement.free ? [] : (occupiedByCell.get(placement.cell.join(",")) ?? []);
          if (occupants.length > 0) {
            placementErrors.push({
              index: placement.index, reason: "CELL_OCCUPIED", message: "cell already contains an actor.",
              details: { cell: [...placement.cell], occupants: occupants.map((id) => {
                const occupant = model.actor(id)!;
                return { editor_id: id, item_id: occupant.itemId, color_linear_rgb: occupant.color === null ? null : [...occupant.color] };
              }) },
            });
          } else {
            available.push({ index: placement.index, actor: placement.actor });
          }
        }
        let ids: number[] = [];
        if (available.length > 0) mutate((current) => { ids = current.placeAll(available.map(({ actor }) => actor), `批量放置 ${available.length} 个`); });
        return finish({
          placed_actors: ids.map((id, index) => ({
            index: available[index].index,
            ...actorSummary(model, model.actor(id)!),
          })),
          placement_errors: placementErrors.sort((left, right) => left.index - right.index),
        });
      }
      if (action === "move_actors") {
        const ids = actorIds(model, params.actor_ids);
        const delta = vector(params.delta, "delta");
        // `EditorModel.move` clamps one shared integer delta against the selection
        // bounds, then rejects an occupied or duplicated target. Pre-checking the
        // *unclamped* delta here would refuse moves the editor would have clamped
        // into the map -- which is exactly what a drag to the edge is supposed to
        // do. The returned cells are the answer; never assume the delta landed.
        let moved = false;
        mutate((current) => { moved = current.move(ids, delta); });
        if (!moved && delta.some((axis) => axis !== 0)) {
          fail(
            "MOVE_REJECTED",
            "The actors cannot move by this delta: the destination is occupied, two of them would share a cell, or the move would leave the map.",
            { delta },
          );
        }
        return finish({ actors: ids.map((id) => actorSummary(model, model.actor(id)!)) });
      }
      if (action === "delete_actors") {
        const ids = actorIds(model, params.actor_ids);
        const candidates = [...new Set([...ids, ...model.pairPartners(ids)])];
        for (const id of candidates) actorIds(model, [id]);
        mutate((current) => current.erase(ids));
        return finish({ deleted_actor_ids: candidates.filter((id) => model.actor(id) === null) });
      }
      if (action === "connect_actors") {
        const mainId = integer(params.main_actor_id, "main_actor_id");
        const children = idList(params.child_actor_ids, "child_actor_ids");
        if (children.includes(mainId)) {
          fail("INVALID_PARAMS", "child_actor_ids must not contain main_actor_id.");
        }
        requireActors(model, [mainId, ...children]);
        const catalog = state.itemCatalog;
        if (!catalog) fail("CATALOG_UNAVAILABLE", "The editor item catalog is not loaded.");
        const mainActor = model.actor(mainId)!;
        const mainItem = catalog.byId.get(mainActor.itemId);
        if (!mainItem) {
          fail("CATALOG_UNAVAILABLE", `Item ${mainActor.itemId} is missing from the loaded catalog.`);
        }
        if (mainItem.childItemId === 0) {
          fail("ITEM_NOT_CONNECTABLE", "The main actor's item does not accept group children.", {
            actor_id: mainId,
            item_id: mainActor.itemId,
          });
        }
        for (const id of children) {
          const child = model.actor(id)!;
          if (child.itemId !== mainItem.childItemId) {
            fail("CHILD_ITEM_MISMATCH", `Actor ${id} is not a child item of actor ${mainId}.`, {
              actor_id: id,
              item_id: child.itemId,
              expected_item_id: mainItem.childItemId,
            });
          }
        }
        // A pair is indivisible and `withGroup` would silently drop its link, stranding
        // the partner item that has no build-menu entry. Refuse before touching anything.
        const pairs = pairByMember(model);
        for (const id of [mainId, ...children]) {
          const pair = pairs.get(id);
          if (!pair) continue;
          fail("ACTOR_IN_PAIR", `Actor ${id} is half of a pair; disconnect it first.`, {
            actor_id: id,
            main_actor_id: pair.main,
            child_actor_ids: [...pair.children],
          });
        }
        const members = touchedMembers(model, [mainId, ...children]);
        // `withGroup` always builds a new array, so the editor would report a change and
        // push a history entry even when the group already is exactly this. Asking for the
        // same group twice must not cost the user their redo stack.
        if (sameGroup(model.linkFor(mainId), mainId, children)) {
          return finish({ links: linkSummaries(model, members) });
        }
        let accepted = false;
        mutate((current) => { accepted = current.connect(mainId, children); });
        if (!accepted) fail("CONNECT_REJECTED", "The editor refused the connection.");
        return finish({ links: linkSummaries(model, members) });
      }
      if (action === "disconnect_actors") {
        const ids = actorIds(model, params.actor_ids);
        const members = touchedMembers(model, ids);
        // Nothing linked: the editor's own "disconnect" would be a no-op transaction, so
        // skip it rather than spend an undo step on a request that asks for no change.
        if (members.size > ids.length) {
          let accepted = false;
          mutate((current) => { accepted = current.disconnect(ids); });
          if (!accepted) fail("DISCONNECT_REJECTED", "The editor refused to disconnect these actors.");
        }
        return finish({ links: linkSummaries(model, members) });
      }
      if (action === "undo" || action === "redo") {
        const available = action === "undo" ? state.canUndo : state.canRedo;
        if (available) {
          context.runHistory(action);
        }
        const current = context.getState();
        if (available && current.model === model && revisionOf(current) === beforeRevision) {
          fail("HISTORY_FAILED", "The application could not traverse its combined history.");
        }
        return finish({ can_undo: current.canUndo, can_redo: current.canRedo });
      }
      return fail("UNKNOWN_ACTION", `Unsupported action: ${action}.`);
    },
  };
}
