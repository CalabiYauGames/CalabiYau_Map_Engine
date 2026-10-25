import type { ItemCatalogEntry } from "../api/contracts";
import {
  actorCell,
  MOSA_SETTINGS_ITEM_ID,
  type EditorActor,
} from "../editor/actors";
import { withinGrid, type Cell } from "../editor/cells";
import { linearRgb } from "../editor/linearColor";
import { linkMembers, type EditorLink, type EditorPairLink } from "../editor/links";
import type { EditorModel } from "../editor/model";
import type {
  MapEngineAdapterContext,
  MapEngineApplicationState,
  MapEngineMcpAdapter,
} from "./types";

const MAX_PAGE_SIZE = 500;
const MAX_ACTOR_IDS = 256;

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

function page(params: Record<string, unknown>): { offset: number; limit: number } {
  return {
    offset: integer(params.offset ?? 0, "offset", 0),
    limit: integer(params.limit ?? 100, "limit", 1, MAX_PAGE_SIZE),
  };
}

function placeableItem(item: ItemCatalogEntry): boolean {
  return item.id !== MOSA_SETTINGS_ITEM_ID && item.name.trim().length > 0;
}

function itemSummary(item: ItemCatalogEntry) {
  return {
    item_id: item.id,
    name: item.name,
    description: item.description,
    category: item.category,
    colorable: item.colorable,
    transform_mode: item.transformMode,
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
  // Both clocks increase on undo/redo; domain-only history must invalidate clients too.
  const revisionOf = (state: MapEngineApplicationState): number => (
    (state.model?.revision ?? 0) + state.projectRevision
  );
  const sessionOf = (model: EditorModel): string => {
    let id = sessionIds.get(model);
    if (!id) {
      id = crypto.randomUUID();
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
      const expected = integer(params.expected_revision, "expected_revision", 0);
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
    // 自动启用编辑模式，无需检查
    if (!state.editing) {
      context.enableEditMode?.();
    }
  };
  const idList = (value: unknown, name: string, allowEmpty = false): number[] => {
    if (!Array.isArray(value) || value.length > MAX_ACTOR_IDS || (!allowEmpty && value.length === 0)) {
      fail("INVALID_PARAMS", `${name} must contain ${allowEmpty ? "0" : "1"}..${MAX_ACTOR_IDS} IDs.`);
    }
    const ids = value.map((id, index) => integer(id, `${name}[${index}]`));
    if (new Set(ids).size !== ids.length) fail("INVALID_PARAMS", `${name} must not contain duplicates.`);
    return ids;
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
          read_only: state.readOnly,
          read_only_reason: state.readOnlyReason,
          editing: state.editing,
          tool: state.tool,
          preview: state.preview,
          grid: model ? { ...model.bounds } : null,
          persistent_actor_count: model?.counts().total ?? 0,
        };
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
        fields(params, ["item_id", "selected_only", "offset", "limit", "expected_revision", "map_session_id"]);
        const model = checkSnapshot(state, params, false);
        const { offset, limit } = page(params);
        const itemId = params.item_id === undefined ? null : integer(params.item_id, "item_id", 0, 0xffff);
        if (params.selected_only !== undefined && typeof params.selected_only !== "boolean") {
          fail("INVALID_PARAMS", "selected_only must be a boolean.");
        }
        const actors = model.actors()
          .filter((actor) => (itemId === null || actor.itemId === itemId)
            && (!params.selected_only || model.isSelected(actor.id)));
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
      const actionFields: Record<string, readonly string[]> = {
        select_actors: ["actor_ids", "mode"],
        place_actor: ["item_id", "cell", "rotation_index", "color_linear_rgb"],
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
      if (action === "place_actor") {
        const itemId = integer(params.item_id, "item_id", 0, 0xffff);
        const cell = vector(params.cell, "cell");
        const rotationIndex = integer(params.rotation_index ?? 0, "rotation_index", 0, 3);
        if (!withinGrid(cell, model.bounds)) fail("OUT_OF_BOUNDS", "cell is outside the map grid.");
        const catalog = state.itemCatalog;
        if (!catalog) fail("CATALOG_UNAVAILABLE", "The editor item catalog is not loaded.");
        const item = catalog.byId.get(itemId);
        if (!item || !placeableItem(item) || item.connectItemId) {
          fail("ITEM_NOT_PLACEABLE", "This item cannot be placed as a standalone actor through MCP.");
        }
        if (item.transformMode !== 1 && item.transformMode !== 2 && item.transformMode !== 3) {
          fail("CATALOG_UNAVAILABLE", "This item's native transform mode is invalid.");
        }
        const itemParams = catalog.itemParams[itemId];
        if (item.customProperty.length > 0
          && (!itemParams || itemParams.length !== item.customProperty.length
            || !itemParams.every(Number.isFinite))) {
          fail("CATALOG_UNAVAILABLE", "This item's native default parameters are missing or invalid.");
        }
        if (model.idsInCells([cell]).length > 0) {
          const occupants = model.idsInCells([cell]).map((id) => {
            const actor = model.actor(id)!;
            return {
              editor_id: actor.id,
              item_id: actor.itemId,
              color_linear_rgb: actor.color === null ? null : [...actor.color],
            };
          });
          fail("CELL_OCCUPIED", "cell already contains an actor.", { cell: [...cell], occupants });
        }
        let color: [number, number, number] = [1, 1, 1];
        if (params.color_linear_rgb !== undefined) {
          const input = params.color_linear_rgb;
          if (!Array.isArray(input) || input.length !== 3 || !input.every((channel) => typeof channel === "number")) {
            fail("INVALID_PARAMS", "color_linear_rgb must contain three finite float32 values.");
          }
          try {
            color = linearRgb(input as [number, number, number]);
          } catch {
            fail("INVALID_PARAMS", "color_linear_rgb must contain three finite float32 values.");
          }
        }
        let ids: number[] = [];
        mutate((current) => {
          ids = current.placeBrush([cell], {
            itemId,
            rotationIndex,
            transformMode: item.transformMode,
            color: item.colorable ? color : null,
            params: itemParams,
          }, "gaps");
        });
        return finish({
          actor: ids.length > 0 ? actorSummary(model, model.actor(ids[0])!) : null,
        });
      }
      if (action === "move_actors") {
        const ids = actorIds(model, params.actor_ids);
        const delta = vector(params.delta, "delta");
        let moved = false;
        mutate((current) => { moved = current.move(ids, delta); });
        if (!moved && delta.some((axis) => axis !== 0)) {
          fail("MOVE_REJECTED", "The actors cannot move into the requested cells.");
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
