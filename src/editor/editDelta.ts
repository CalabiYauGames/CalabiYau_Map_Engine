import {
  actorsEqual,
  colorsEqual,
  paramsEqual,
  transformsEqual,
  type EditorActor,
} from "./actors";
// 中文：模型到渲染器的增量补丁——按 actor 合并、裁剪并标记重置。
import type { EditorLink } from "./links";

// 中文：actor、选区、链接、头部的独立单调版本号。
/** Independent monotonic clocks for the mutable parts of an edit session. */
export interface RevisionVector {
  actors: number;
  selection: number;
  links: number;
  header: number;
}

// 中文：单个 id 的渲染来源状态。
/** What the renderer needs to do for one editor id. */
export type ActorRenderState =
  | { kind: "source" }
  | { kind: "absent" }
  | { kind: "overlay"; actor: EditorActor };

export type ActorFieldMask = number;

// 中文：可影响渲染的 actor 字段位掩码。
/** Fields that can make an actor's rendered representation differ. */
export const ActorFieldMask = {
  State: 1 << 0,
  ItemId: 1 << 1,
  ActorId: 1 << 2,
  Transform: 1 << 3,
  Color: 1 << 4,
  Params: 1 << 5,
  All: (1 << 6) - 1,
} as const;

// 中文：一个 actor 的前后渲染状态变化。
export interface ActorRenderChange {
  id: number;
  before: ActorRenderState;
  after: ActorRenderState;
  /** Recomputed from the final before/after states whenever deltas merge. */
  fieldMask: ActorFieldMask;
}

// 中文：通用的前后值变化。
export interface ValueChange<T> {
  before: T;
  after: T;
}

// 中文：一次编辑会话的连续补丁。
/**
 * A contiguous edit-session patch.
 *
 * Header revisions travel with the patch to keep sequencing contiguous, but a
 * header-only delta is intentionally not render-relevant.
 */
export interface RenderDelta {
  session: number;
  from: RevisionVector;
  to: RevisionVector;
  actors: ActorRenderChange[];
  selection: ValueChange<readonly number[]> | null;
  links: ValueChange<readonly EditorLink[]> | null;
  headerChanged: boolean;
  /** Detailed changes cannot be trusted; rebuild from the current model. */
  requiresReset: boolean;
}

// 中文：模型与渲染器共用的补丁类型。
/** The model uses the same patch before the Store hands it to the renderer. */
export type EditDelta = RenderDelta;

export interface RenderDeltaChanges {
  actors?: readonly ActorRenderChange[];
  selection?: ValueChange<readonly number[]> | null;
  links?: ValueChange<readonly EditorLink[]> | null;
  headerChanged?: boolean;
}

// 中文：比较两个修订向量是否一致。
export function revisionVectorsEqual(a: RevisionVector, b: RevisionVector): boolean {
  return a.actors === b.actors
    && a.selection === b.selection
    && a.links === b.links
    && a.header === b.header;
}

// 中文：把模型的稀疏记录转换成渲染操作。
/** Convert the model's sparse entry representation into a render operation. */
export function actorRenderState(
  id: number,
  entry: EditorActor | null | undefined,
): ActorRenderState {
  if (entry !== null && entry !== undefined) return { kind: "overlay", actor: entry };
  if (id >= 0 && entry === undefined) return { kind: "source" };
  return { kind: "absent" };
}

export function actorRenderStatesEqual(a: ActorRenderState, b: ActorRenderState): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== "overlay" || b.kind !== "overlay") return true;
  return actorsEqual(a.actor, b.actor);
}

// 中文：求两个渲染状态间实际变化的字段。
/** Fields changed between two semantic states. A state transition needs all data. */
export function actorFieldMask(before: ActorRenderState, after: ActorRenderState): ActorFieldMask {
  if (actorRenderStatesEqual(before, after)) return 0;
  if (before.kind !== "overlay" || after.kind !== "overlay") return ActorFieldMask.All;

  let mask = 0;
  if (before.actor.itemId !== after.actor.itemId) mask |= ActorFieldMask.ItemId;
  if (before.actor.actorId !== after.actor.actorId) mask |= ActorFieldMask.ActorId;
  if (!transformsEqual(before.actor.transform, after.actor.transform)) mask |= ActorFieldMask.Transform;
  if (!colorsEqual(before.actor.color, after.actor.color)) mask |= ActorFieldMask.Color;
  if (!paramsEqual(before.actor.params, after.actor.params)) mask |= ActorFieldMask.Params;
  return mask;
}

export function actorRenderChange(
  id: number,
  before: EditorActor | null | undefined,
  after: EditorActor | null | undefined,
): ActorRenderChange | null {
  const beforeState = actorRenderState(id, before);
  const afterState = actorRenderState(id, after);
  if (actorRenderStatesEqual(beforeState, afterState)) return null;
  return { id, before: beforeState, after: afterState, fieldMask: actorFieldMask(beforeState, afterState) };
}

// 中文：构造一个不含重置的补丁。
export function makeRenderDelta(
  session: number,
  from: RevisionVector,
  to: RevisionVector,
  changes: RenderDeltaChanges = {},
): RenderDelta {
  return {
    session,
    from: { ...from },
    to: { ...to },
    actors: [...(changes.actors ?? [])],
    selection: changes.selection ?? null,
    links: changes.links ?? null,
    headerChanged: changes.headerChanged ?? false,
    requiresReset: false,
  };
}

function selectionsEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const ids = new Set(a);
  return ids.size === b.length && b.every((id) => ids.has(id));
}

function resetDelta(
  session: number,
  from: RevisionVector,
  to: RevisionVector,
  headerChanged: boolean,
): RenderDelta {
  return {
    session,
    from: { ...from },
    to: { ...to },
    actors: [],
    selection: null,
    links: null,
    headerChanged,
    requiresReset: true,
  };
}

function normalizeDelta(delta: RenderDelta): RenderDelta {
  if (delta.requiresReset) {
    return resetDelta(delta.session, delta.from, delta.to, delta.headerChanged);
  }
  const actors = delta.actors.flatMap((change) => {
    if (actorRenderStatesEqual(change.before, change.after)) return [];
    return [{ ...change, fieldMask: actorFieldMask(change.before, change.after) }];
  });
  const selection = delta.selection
    && !selectionsEqual(delta.selection.before, delta.selection.after)
    ? delta.selection
    : null;
  const links = delta.links && delta.links.before !== delta.links.after
    ? delta.links
    : null;
  return { ...delta, actors, selection, links };
}

// 中文：合并相邻补丁；版本断裂时退化为全量重置。
/**
 * Merge adjacent patches while retaining the earliest before and latest after.
 * A session switch or revision gap degrades to an explicit full-reset request.
 */
export function mergeRenderDeltas(current: RenderDelta | null, next: RenderDelta): RenderDelta {
  const normalizedNext = normalizeDelta(next);
  if (current === null) return normalizedNext;
  const normalizedCurrent = normalizeDelta(current);

  if (normalizedCurrent.session !== normalizedNext.session) {
    return resetDelta(
      normalizedNext.session,
      normalizedNext.from,
      normalizedNext.to,
      normalizedNext.headerChanged,
    );
  }
  if (!revisionVectorsEqual(normalizedCurrent.to, normalizedNext.from)) {
    return resetDelta(
      normalizedNext.session,
      normalizedCurrent.from,
      normalizedNext.to,
      normalizedCurrent.headerChanged || normalizedNext.headerChanged,
    );
  }
  if (normalizedCurrent.requiresReset || normalizedNext.requiresReset) {
    return resetDelta(
      normalizedNext.session,
      normalizedCurrent.from,
      normalizedNext.to,
      normalizedCurrent.headerChanged || normalizedNext.headerChanged,
    );
  }

  const actors = new Map<number, ActorRenderChange>();
  for (const change of normalizedCurrent.actors) actors.set(change.id, { ...change });
  for (const change of normalizedNext.actors) {
    const existing = actors.get(change.id);
    if (!existing) {
      actors.set(change.id, { ...change });
      continue;
    }
    if (actorRenderStatesEqual(existing.before, change.after)) {
      actors.delete(change.id);
      continue;
    }
    actors.set(change.id, {
      id: change.id,
      before: existing.before,
      after: change.after,
      fieldMask: actorFieldMask(existing.before, change.after),
    });
  }

  let selection = normalizedCurrent.selection;
  if (normalizedNext.selection) {
    const before = selection?.before ?? normalizedNext.selection.before;
    selection = selectionsEqual(before, normalizedNext.selection.after)
      ? null
      : { before, after: normalizedNext.selection.after };
  }

  let links = normalizedCurrent.links;
  if (normalizedNext.links) {
    const before = links?.before ?? normalizedNext.links.before;
    // Link-array identity is the model's mutation contract. Undo/redo restores
    // those exact arrays, allowing a round trip to collapse here.
    links = before === normalizedNext.links.after
      ? null
      : { before, after: normalizedNext.links.after };
  }

  return {
    session: normalizedCurrent.session,
    from: { ...normalizedCurrent.from },
    to: { ...normalizedNext.to },
    actors: [...actors.values()],
    selection,
    links,
    headerChanged: normalizedCurrent.headerChanged || normalizedNext.headerChanged,
    requiresReset: false,
  };
}

export const mergeEditDeltas = mergeRenderDeltas;

// 中文：判断补丁是否需要唤醒增量渲染。
/** Whether publishing this delta should wake the incremental renderer. */
export function hasRenderChanges(delta: RenderDelta | null): boolean {
  return delta !== null && (
    delta.requiresReset
    || delta.actors.length > 0
    || delta.selection !== null
    || delta.links !== null
  );
}
