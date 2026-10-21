/**
 * How one placed actor is attached to another, in the editor's own ids.
 *
 * The file addresses actors by `actorId` (the `Ord`), but an id that only
 * exists once a record has been written is no use to a model whose actors are
 * being dragged around and undone. So the editor keeps links in the same ids
 * everything else uses -- a source actor's record index, or the negative
 * counter a placed one gets -- and converts to `actorId` once, at save time.
 *
 * The file has two kinds, and the difference is not cosmetic:
 *
 * - A **pair** (`ConnectItemID`, 89 -> 92 and 112 -> 113) joins an item to a
 *   partner that has no entry in the build menu at all. Half a pair is not a
 *   smaller thing than a pair; it is a broken one, so the two are placed,
 *   copied and deleted as a unit.
 * - A **group** (`ChildItemID`) joins a 计分板 to its 得分区, a 小兵出生点 to
 *   its patrol route. Children are ordinary placeable items, so a child with no
 *   group is perfectly legal and the attachment is a separate act. **The child
 *   order is the route order**, which is why this is a list.
 *
 * The editor adds an `orphan` path for live runs after a missing/deleted node.
 * It is visual repair state only and is never written into the native maps.
 */

// 中文：actor 之间的配对/编组关系，以及编辑器 id 与文件 actorId 的转换。
import type { MapLinks } from "../api/contracts";

// 中文：链接种类：配对或编组。
export type LinkKind = "pair" | "group";

// 中文：成对放置的两个 actor。
export interface EditorPairLink {
  kind: "pair";
  /** Editor id of the actor the player placed. */
  main: number;
  /** Editor id of the paired actor. */
  children: number[];
}

// 中文：按顺序排列的编组路径。
export interface EditorGroupLink {
  kind: "group";
  /** Root of the ordered path. */
  main: number;
  /** Remaining path nodes, in traversal order. */
  children: number[];
}

// 中文：上游缺失后保留的编辑器专用孤立路径。
/**
 * A surviving run after its upstream path was broken.
 *
 * The native map format cannot store a group without a live main actor. This
 * editor-only link keeps the remaining order visible for repair and undo, but
 * `toMapLinks` deliberately never writes it.
 */
export interface EditorOrphanLink {
  kind: "orphan";
  nodes: number[];
}

export type RootedEditorLink = EditorPairLink | EditorGroupLink;
export type EditorLink = RootedEditorLink | EditorOrphanLink;

// 中文：物品可关联的配对/子项 id。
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

// 中文：链接涉及的全部 id。
/** Every id a link mentions. */
export function linkMembers(link: EditorLink): number[] {
  return link.kind === "orphan" ? [...link.nodes] : [link.main, ...link.children];
}

// 中文：查找 id 所属链接。
/** The link an id takes part in, or null. An id is in at most one. */
export function linkOf(links: readonly EditorLink[], id: number): EditorLink | null {
  return links.find((link) => linkMembers(link).includes(id)) ?? null;
}

// 中文：删除/复制时必须一并带上的配对伙伴。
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

type EditorPathLink = EditorGroupLink | EditorOrphanLink;

function pathNodes(link: EditorPathLink): number[] {
  return link.kind === "orphan" ? link.nodes : [link.main, ...link.children];
}

function pathRun(nodes: readonly number[], rooted: boolean): EditorLink | null {
  if (nodes.length < 2) return null;
  return rooted
    ? { kind: "group", main: nodes[0], children: nodes.slice(1) }
    : { kind: "orphan", nodes: [...nodes] };
}

/** Remove nodes without ever joining the two sides of a gap. */
function pathWithout(link: EditorPathLink, removed: ReadonlySet<number>): EditorLink[] {
  const result: EditorLink[] = [];
  let run: number[] = [];
  let rooted = link.kind === "group";
  const flush = (): void => {
    const next = pathRun(run, rooted);
    if (next) result.push(next);
    run = [];
    rooted = false;
  };
  for (const node of pathNodes(link)) {
    if (removed.has(node)) flush();
    else run.push(node);
  }
  flush();
  return result;
}

// 中文：删除 actor 后保留的链接；未变化时返回原数组。
/**
 * The links that survive `removed` disappearing.
 *
 * A pair loses any member and the whole link goes -- callers are expected to
 * have deleted the partner too, and a pair of one is not a thing. A group keeps
 * only the uninterrupted prefix rooted at its main. Live runs after a gap are
 * retained as editor-only orphan paths, so they stay visible without being
 * silently reconnected across the actor that disappeared.
 *
 * Returns the array it was given when nothing changed, so a caller can tell a
 * real change from a rebuild by identity -- counting is not enough, because a
 * group that merely lost a child leaves the length alone.
 */
export function withoutActors(links: readonly EditorLink[], removed: ReadonlySet<number>): readonly EditorLink[] {
  const kept: EditorLink[] = [];
  let changed = false;
  for (const link of links) {
    if (!linkMembers(link).some((member) => removed.has(member))) {
      kept.push(link);
      continue;
    }
    changed = true;
    if (link.kind !== "pair") kept.push(...pathWithout(link, removed));
  }
  return changed ? kept : links;
}

// 中文：断开指定编组节点而不移动 actor。
/**
 * Break the path before each named group node, leaving every actor in place.
 * Clicking an existing orphan removes that diagnostic path altogether.
 */
export function unlinked(links: readonly EditorLink[], ids: ReadonlySet<number>): readonly EditorLink[] {
  const kept: EditorLink[] = [];
  let changed = false;
  for (const link of links) {
    if (!linkMembers(link).some((member) => ids.has(member))) {
      kept.push(link);
      continue;
    }
    changed = true;
    if (link.kind === "pair" || link.kind === "orphan") continue;

    const nodes = pathNodes(link);
    let run: number[] = [];
    let rooted = true;
    const flush = (): void => {
      const next = pathRun(run, rooted);
      if (next) kept.push(next);
      run = [];
      rooted = false;
    };
    for (let index = 0; index < nodes.length; index += 1) {
      const node = nodes[index];
      if (!ids.has(node)) {
        run.push(node);
        continue;
      }
      flush();
      // The root itself becomes standalone. A child begins the ownerless tail.
      if (index > 0) run.push(node);
    }
    flush();
  }
  return changed ? kept : links;
}

// 中文：用给定主节点与子节点重建编组。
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
  const kept: EditorLink[] = [];
  for (const link of links) {
    const intersects = linkMembers(link).some((member) => touched.has(member));
    if (!intersects) {
      kept.push(link);
      continue;
    }
    if (link.kind === "pair") continue;
    // The members selected for the rebuilt path are removed below. Any
    // uninterrupted old run left behind stays visible as an orphan instead of
    // being silently bridged or forgotten.
    kept.push(...pathWithout(link, touched));
  }
  if (children.length === 0) return kept;
  return [...kept, { kind: "group", main, children: [...children] }];
}

/* -------------------------------------------------------------------------- *
 * Crossing between editor ids and the file's actor IDs.
 * -------------------------------------------------------------------------- */

// 中文：把文件链接读入编辑器 id，跳过悬空引用。
/**
 * Read the file's maps into editor ids without joining across unresolved ids.
 *
 * An entry naming an actor the file does not contain is a dangling handle --
 * the very thing this module exists to stop the editor writing. The rooted
 * prefix stays saveable, while later live runs become red orphan paths.
 * `dropped` reports the invalid handles because repairing a file is worth a word.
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
    const mainResolved = mainId !== null;
    if (!mainResolved) dropped += 1;
    const seen = new Set<number>();
    const resolvedRuns: EditorLink[] = [];
    let run: number[] = [];
    let rooted = mainResolved;
    if (mainId !== null) {
      run.push(mainId);
      seen.add(mainId);
    }
    const flush = (): void => {
      const next = pathRun(run, rooted);
      if (next) resolvedRuns.push(next);
      run = [];
      rooted = false;
    };
    for (const child of group.children) {
      const childId = resolve(child);
      if (childId === null || seen.has(childId)) {
        // A missing main was already counted as the broken group entry, matching
        // the old diagnostic count while still recovering any live child runs.
        if (mainResolved) dropped += 1;
        flush();
        continue;
      }
      seen.add(childId);
      run.push(childId);
    }
    flush();
    for (const resolved of resolvedRuns) {
      for (const member of linkMembers(resolved)) claimed.add(member);
      editor.push(resolved);
    }
  }
  return { links: editor, dropped };
}

// 中文：把编辑器链接写回文件的两张映射表。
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
    if (link.kind === "orphan") continue;
    const main = actorIdOf(link.main);
    if (!main) continue;
    const children = link.children.map(actorIdOf).filter((actorId): actorId is number => !!actorId);
    if (children.length !== link.children.length) continue;
    if (link.kind === "pair") out.pairs.push([main, children[0]]);
    else out.groups.push({ main, children });
  }
  return out;
}
