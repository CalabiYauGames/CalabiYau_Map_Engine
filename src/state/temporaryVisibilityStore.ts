import { create } from "zustand";

// 中文：临时显示开关——只影响视口的绘制与拾取，不写入文件、不进入撤销历史。

/** The slice of an `EditorModel` that temporary visibility reads. */
export interface TemporaryVisibilityModel {
  actor(id: number): unknown;
  projectedActorIds(ownerId?: string): number[];
  projectedOwnerId(id: number): string | null;
}

/**
 * What one edit session has hidden for the moment.
 *
 * Keyed by editor id rather than by durable Project id: an editor id is stable
 * for the life of its `EditorModel`, and the model is the scope the hidden set
 * lives in -- a new map session starts with nothing hidden, and a Prefab stage
 * has a model, and therefore a hidden set, of its own.
 */
export interface TemporaryHiddenSet {
  /** Loose structures, Object members, and Prefab members picked without their whole instance. */
  readonly actorIds: ReadonlySet<number>;
  /**
   * Whole Prefab instances, kept by owner rather than by member: a definition
   * refresh can project members that did not exist when the instance was hidden.
   */
  readonly prefabInstanceIds: ReadonlySet<string>;
}

const EMPTY_HIDDEN: TemporaryHiddenSet = Object.freeze({
  actorIds: new Set<number>(),
  prefabInstanceIds: new Set<string>(),
});

// 中文：把一组编辑器 id 归纳成隐藏目标——整实例选中的预制件按实例记录，其余按 id。
/** Fold editor ids into hide targets: a fully covered Prefab instance by owner, anything else by id. */
export function temporaryVisibilityTargets(
  model: TemporaryVisibilityModel,
  ids: readonly number[],
): TemporaryHiddenSet {
  const actorIds = new Set<number>();
  const prefabInstanceIds = new Set<string>();
  const projectedByOwner = new Map<string, number[]>();
  for (const id of ids) {
    const ownerId = model.projectedOwnerId(id);
    if (ownerId === null) {
      actorIds.add(id);
      continue;
    }
    const owned = projectedByOwner.get(ownerId);
    if (owned) owned.push(id);
    else projectedByOwner.set(ownerId, [id]);
  }
  if (projectedByOwner.size > 0) {
    const ownerSizes = new Map<string, number>();
    for (const id of model.projectedActorIds()) {
      const ownerId = model.projectedOwnerId(id);
      if (ownerId !== null && projectedByOwner.has(ownerId)) ownerSizes.set(ownerId, (ownerSizes.get(ownerId) ?? 0) + 1);
    }
    for (const [ownerId, owned] of projectedByOwner) {
      if (new Set(owned).size === ownerSizes.get(ownerId)) prefabInstanceIds.add(ownerId);
      else for (const id of owned) actorIds.add(id);
    }
  }
  return { actorIds, prefabInstanceIds };
}

// 中文：把隐藏集合解析为当前仍存在的编辑器 id。
/** The live editor ids a hidden set covers; ids the model no longer has are left out. */
export function resolveTemporaryHidden(
  model: TemporaryVisibilityModel,
  hidden: TemporaryHiddenSet | null | undefined,
): Set<number> {
  const ids = new Set<number>();
  if (!hidden) return ids;
  for (const id of hidden.actorIds) {
    if (model.actor(id) !== null) ids.add(id);
  }
  if (hidden.prefabInstanceIds.size > 0) {
    for (const id of model.projectedActorIds()) {
      const ownerId = model.projectedOwnerId(id);
      if (ownerId !== null && hidden.prefabInstanceIds.has(ownerId)) ids.add(id);
    }
  }
  return ids;
}

export function temporaryHiddenIsEmpty(hidden: TemporaryHiddenSet | null | undefined): boolean {
  return !hidden || (hidden.actorIds.size === 0 && hidden.prefabInstanceIds.size === 0);
}

/**
 * Hidden sets by model identity.
 *
 * Outside the Zustand state on purpose: a WeakMap lets a closed session's set
 * go with its model, and the state only carries a revision for subscribers.
 */
const hiddenByModel = new WeakMap<object, TemporaryHiddenSet>();

interface TemporaryVisibilityState {
  /** Bumped on every change to any model's hidden set. */
  revision: number;
  hiddenFor(model: TemporaryVisibilityModel | null | undefined): TemporaryHiddenSet;
  /** Hide these editor ids (and the whole instances they cover). */
  hide(model: TemporaryVisibilityModel, ids: readonly number[]): void;
  /** Show these editor ids again; any member of a hidden instance shows the whole instance. */
  show(model: TemporaryVisibilityModel, ids: readonly number[]): void;
  /** Show everything this model hid, returning the live ids that came back. */
  showAll(model: TemporaryVisibilityModel): number[];
}

export const useTemporaryVisibilityStore = create<TemporaryVisibilityState>((set) => ({
  revision: 0,
  hiddenFor: (model) => (model ? hiddenByModel.get(model) ?? EMPTY_HIDDEN : EMPTY_HIDDEN),
  hide: (model, ids) => {
    if (ids.length === 0) return;
    const current = hiddenByModel.get(model) ?? EMPTY_HIDDEN;
    const targets = temporaryVisibilityTargets(model, ids);
    const actorIds = new Set(current.actorIds);
    const prefabInstanceIds = new Set(current.prefabInstanceIds);
    for (const id of targets.actorIds) actorIds.add(id);
    for (const ownerId of targets.prefabInstanceIds) prefabInstanceIds.add(ownerId);
    if (actorIds.size === current.actorIds.size && prefabInstanceIds.size === current.prefabInstanceIds.size) return;
    hiddenByModel.set(model, { actorIds, prefabInstanceIds });
    set((state) => ({ revision: state.revision + 1 }));
  },
  show: (model, ids) => {
    const current = hiddenByModel.get(model);
    if (!current || ids.length === 0) return;
    const actorIds = new Set(current.actorIds);
    const prefabInstanceIds = new Set(current.prefabInstanceIds);
    for (const id of ids) {
      actorIds.delete(id);
      const ownerId = model.projectedOwnerId(id);
      if (ownerId !== null) prefabInstanceIds.delete(ownerId);
    }
    if (actorIds.size === current.actorIds.size && prefabInstanceIds.size === current.prefabInstanceIds.size) return;
    if (actorIds.size === 0 && prefabInstanceIds.size === 0) hiddenByModel.delete(model);
    else hiddenByModel.set(model, { actorIds, prefabInstanceIds });
    set((state) => ({ revision: state.revision + 1 }));
  },
  showAll: (model) => {
    const current = hiddenByModel.get(model);
    if (!current) return [];
    const revealed = [...resolveTemporaryHidden(model, current)];
    hiddenByModel.delete(model);
    set((state) => ({ revision: state.revision + 1 }));
    return revealed;
  },
}));
