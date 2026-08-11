/**
 * How one placed actor is attached to another, in the editor's own ids.
 *
 * The file addresses actors by `actorId` (the `Ord`), but an id that only
 * exists once a record has been written is no use to a model whose actors are
 * being dragged around and undone. So the editor keeps links in the same ids
 * everything else uses -- a source actor's record index, or the negative
 * counter a placed one gets -- and converts to `actorId` once, at save time.
 *
 * Two kinds, and the difference is not cosmetic:
 *
 * - A **pair** (`ConnectItemID`, 89 -> 92 and 112 -> 113) joins an item to a
 *   partner that has no entry in the build menu at all. Half a pair is not a
 *   smaller thing than a pair; it is a broken one, so the two are placed,
 *   copied and deleted as a unit.
 * - A **group** (`ChildItemID`) joins a 计分板 to its 得分区, a 小兵出生点 to
 *   its patrol route. Children are ordinary placeable items, so a child with no
 *   group is perfectly legal and the attachment is a separate act. **The child
 *   order is the route order**, which is why this is a list.
 */

import type { MapLinks } from "../api/contracts";

export type LinkKind = "pair" | "group";

export interface EditorLink {
  kind: LinkKind;
  /** Editor id of the actor the player placed. */
  main: number;
  /** Editor ids attached to it: exactly one for a pair. */
  children: number[];
}

/** What an item may be attached to, as `items-v1.json` publishes it. */
export interface ItemRelations {
  /** ItemID of the partner placed alongside this item, or 0. */
  connectItemId(itemId: number): number;
  /** ItemID this item accepts as a group child, or 0. */
  childItemId(itemId: number): number;
}

export function relationsFrom(
  byId: ReadonlyMap<number, { connectItemId?: number; childItemId?: number }>,
): ItemRelations {
  return {
    connectItemId: (itemId) => byId.get(itemId)?.connectItemId ?? 0,
    childItemId: (itemId) => byId.get(itemId)?.childItemId ?? 0,
  };
}

/** Every id a link mentions. */
export function linkMembers(link: EditorLink): number[] {
  return [link.main, ...link.children];
}

/** The link an id takes part in, or null. An id is in at most one. */
export function linkOf(links: readonly EditorLink[], id: number): EditorLink | null {
  return links.find((link) => link.main === id || link.children.includes(id)) ?? null;
}

/**
 * The ids that have to go along with `ids` when they are deleted or copied.
 *
 * Only pairs pull: a partner with no menu entry cannot stand alone, so removing
 * an entry portal without its exit leaves a record the game will spawn and
 * never reach. Group children can, so they are left where they are.
 */
export function pairPartnersOf(links: readonly EditorLink[], ids: Iterable<number>): number[] {
  const wanted = new Set(ids);
  const extra: number[] = [];
  for (const link of links) {
    if (link.kind !== "pair") continue;
    for (const member of linkMembers(link)) {
      if (!wanted.has(member)) continue;
      for (const other of linkMembers(link)) {
        if (!wanted.has(other) && !extra.includes(other)) extra.push(other);
      }
      break;
    }
  }
  return extra;
}

/**
 * The links that survive `removed` disappearing.
 *
 * A pair loses any member and the whole link goes -- callers are expected to
 * have deleted the partner too, and a pair of one is not a thing. A group keeps
 * going with fewer children, and only dissolves when its main is gone: the
 * children outlive it as ordinary actors, which is exactly what they are.
 *
 * Returns the array it was given when nothing changed, so a caller can tell a
 * real change from a rebuild by identity -- counting is not enough, because a
 * group that merely lost a child leaves the length alone.
 */
export function withoutActors(links: readonly EditorLink[], removed: ReadonlySet<number>): readonly EditorLink[] {
  const kept: EditorLink[] = [];
  let changed = false;
  for (const link of links) {
    if (removed.has(link.main)) {
      changed = true;
      continue;
    }
    if (link.kind === "pair") {
      if (link.children.some((child) => removed.has(child))) {
        changed = true;
        continue;
      }
      kept.push(link);
      continue;
    }
    const children = link.children.filter((child) => !removed.has(child));
    if (children.length === link.children.length) {
      kept.push(link);
      continue;
    }
    changed = true;
    if (children.length > 0) kept.push({ ...link, children });
  }
  return changed ? kept : links;
}

/** Drop whatever links `ids` take part in, leaving the actors themselves. */
export function unlinked(links: readonly EditorLink[], ids: ReadonlySet<number>): EditorLink[] {
  return links.filter((link) => !linkMembers(link).some((member) => ids.has(member)));
}

/**
 * Attach `children` to `main`, replacing whatever either was part of.
 *
 * Replacing rather than merging is what makes the 连接 tool predictable: the
 * selection the user made *is* the group afterwards, in the order they picked,
 * and a child that belonged to another main moves rather than being shared.
 * The file's map is `TMap<int32, TArray<int32>>`, so one child under two mains
 * is representable and meaningless.
 */
export function withGroup(links: readonly EditorLink[], main: number, children: readonly number[]): EditorLink[] {
  const touched = new Set<number>([main, ...children]);
  const kept = links.filter((link) => {
    if (link.kind === "pair") return !linkMembers(link).some((member) => touched.has(member));
    return link.main !== main;
  }).map((link) => {
    if (link.kind !== "group") return link;
    const remaining = link.children.filter((child) => !touched.has(child));
    return remaining.length === link.children.length ? link : { ...link, children: remaining };
  }).filter((link) => link.kind !== "group" || link.children.length > 0);
  if (children.length === 0) return kept;
  return [...kept, { kind: "group", main, children: [...children] }];
}

/* -------------------------------------------------------------------------- *
 * Crossing between editor ids and the file's actor IDs.
 * -------------------------------------------------------------------------- */

/**
 * Read the file's maps into editor ids, dropping what cannot be resolved.
 *
 * An entry naming an actor the file does not contain is a dangling handle --
 * the very thing this module exists to stop the editor writing -- so it is
 * dropped on the way in rather than carried and re-emitted. `dropped` says how
 * many, because silently repairing a user's file is worth a word.
 */
export function fromMapLinks(
  links: MapLinks,
  idOf: (actorId: number) => number | undefined,
): { links: EditorLink[]; dropped: number } {
  const editor: EditorLink[] = [];
  let dropped = 0;
  const claimed = new Set<number>();
  const resolve = (actorId: number): number | null => {
    const id = idOf(actorId);
    return id === undefined || claimed.has(id) ? null : id;
  };
  for (const [main, partner] of links.pairs) {
    const mainId = resolve(main);
    const partnerId = resolve(partner);
    if (mainId === null || partnerId === null || mainId === partnerId) {
      dropped += 1;
      continue;
    }
    claimed.add(mainId);
    claimed.add(partnerId);
    editor.push({ kind: "pair", main: mainId, children: [partnerId] });
  }
  for (const group of links.groups) {
    const mainId = resolve(group.main);
    if (mainId === null) {
      dropped += 1;
      continue;
    }
    const children: number[] = [];
    for (const child of group.children) {
      const childId = resolve(child);
      if (childId === null || childId === mainId || children.includes(childId)) dropped += 1;
      else children.push(childId);
    }
    if (children.length === 0) continue;
    claimed.add(mainId);
    for (const child of children) claimed.add(child);
    editor.push({ kind: "group", main: mainId, children });
  }
  return { links: editor, dropped };
}

/**
 * Write editor links back as the file's two maps.
 *
 * A link whose members have not all been given an actor ID is dropped rather
 * than written with a zero, because zero is what every unconnected block
 * carries and a link to it names thousands of actors at once. In practice the
 * model gives every linked actor an ID when it creates one, so this is the
 * assertion rather than the common path.
 */
export function toMapLinks(links: readonly EditorLink[], actorIdOf: (id: number) => number | undefined): MapLinks {
  const out: MapLinks = { pairs: [], groups: [] };
  for (const link of links) {
    const main = actorIdOf(link.main);
    if (!main) continue;
    const children = link.children.map(actorIdOf).filter((actorId): actorId is number => !!actorId);
    if (children.length !== link.children.length) continue;
    if (link.kind === "pair") out.pairs.push([main, children[0]]);
    else out.groups.push({ main, children });
  }
  return out;
}
