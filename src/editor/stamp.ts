/**
 * A copied group of blocks, as something that outlives the map it came from.
 *
 * The clipboard is the one part of the editor that has to survive closing a map
 * and opening another, so a stamp holds no ids, no record indices and no
 * reference to a model -- only what a block *is* and where it sits relative to
 * the group's own lowest corner. That is what makes "copy here, paste there"
 * work across maps, and what lets the whole thing go through `JSON.stringify`
 * into local storage unchanged.
 *
 * Offsets are stored as ordinary transforms anchored at cell (0, 0, 0), so
 * pasting is `translateTransform` and rotating is `rotateTransform` -- the same
 * two functions that move and turn a selection in place. A stamp therefore
 * cannot drift from what the editor does to actors it already holds.
 */

// 中文：跨地图剪贴板——以相对原点存放 actor 与链接，便于复制、旋转与粘贴。
import {
  actorCell,
  mode3Scale,
  rotateTransform,
  translateTransform,
  type EditorActor,
  type EditorTransform,
  type NewActor,
} from "./actors";
import type { EditorLink, LinkKind } from "./links";
import type { Cell, CellBox } from "./cells";
import { isLinearRgb, linearRgb } from "./linearColor";

// 中文：印章中的一个 actor，坐标相对最低角。
export interface StampActor {
  itemId: number;
  color: [number, number, number] | null;
  /** The item's custom-property values, carried so a copy keeps its 血量. */
  params: number[];
  /** Placed as though the stamp's own lowest corner were cell (0, 0, 0). */
  transform: EditorTransform;
}

// 中文：印章内部链接，成员用 actors 下标表示。
/**
 * A relationship inside the stamp, in *stamp indices*.
 *
 * Actor IDs are dropped on copy (see `stampPlacements`), so a link cannot name
 * its members the way the file does; the index into `actors` is the only handle
 * that survives leaving the map. A paste allocates fresh IDs and rebuilds the
 * link from these.
 */
export interface StampLink {
  kind: LinkKind;
  main: number;
  children: number[];
}

// 中文：可序列化的复制组。
export interface Stamp {
  actors: StampActor[];
  /** What is attached to what, by index into `actors`. */
  links: StampLink[];
  /** Footprint in cells: what the paste outline draws and the panel reports. */
  size: [number, number, number];
  /** Which map it was copied from, so the panel can say where it came from. */
  label: string;
  /** Epoch milliseconds, passed in rather than read, so this stays pure. */
  copiedAt: number;
}

function cellBoundsOf(cells: readonly Cell[]): CellBox {
  const min: Cell = [...cells[0]];
  const max: Cell = [...cells[0]];
  for (const cell of cells) {
    for (let axis = 0; axis < 3; axis += 1) {
      if (cell[axis] < min[axis]) min[axis] = cell[axis];
      if (cell[axis] > max[axis]) max[axis] = cell[axis];
    }
  }
  return { min, max };
}

/**
 * Push a group's lowest corner back to the origin, and measure it.
 *
 * Every stamp is normalised this way the moment it is made or turned, which is
 * what lets a paste be "add the anchor cell" with nothing else to remember.
 */
function reanchor(actors: readonly StampActor[]): { actors: StampActor[]; size: [number, number, number] } {
  if (actors.length === 0) return { actors: [], size: [0, 0, 0] };
  const box = cellBoundsOf(actors.map((actor) => actorCell(actor.transform)));
  const delta: Cell = [-box.min[0], -box.min[1], -box.min[2]];
  return {
    actors: actors.map((actor) => ({ ...actor, transform: translateTransform(actor.transform, delta) })),
    size: [box.max[0] - box.min[0] + 1, box.max[1] - box.min[1] + 1, box.max[2] - box.min[2] + 1],
  };
}

// 中文：把选区复制成印章，并只保留完整的链接。
/**
 * Copy a resolved selection, keeping the relationships inside it.
 *
 * A link survives only when every actor it names was copied: a 传送门 entry
 * without its exit is not half a portal to carry along, and the caller is
 * expected to have pulled the partner into the selection already
 * (`EditorModel.pairPartners`). An ordered group keeps only the continuous
 * selected prefix from its main; skipping a middle node must not join the two
 * sides of that gap in the pasted path. Ownerless diagnostic paths are omitted.
 */
export function stampFrom(
  actors: readonly EditorActor[],
  links: readonly EditorLink[],
  label: string,
  copiedAt: number,
): Stamp | null {
  if (actors.length === 0) return null;
  const indexById = new Map(actors.map((actor, index) => [actor.id, index]));
  const stampLinks: StampLink[] = [];
  for (const link of links) {
    if (link.kind === "orphan") continue;
    const main = indexById.get(link.main);
    if (main === undefined) continue;
    const children: number[] = [];
    for (const child of link.children) {
      const index = indexById.get(child);
      if (index === undefined) break;
      children.push(index);
    }
    if (children.length === 0) continue;
    if (link.kind === "pair" && children.length !== link.children.length) continue;
    stampLinks.push({ kind: link.kind, main, children });
  }
  const { actors: anchored, size } = reanchor(actors.map((actor) => ({
    itemId: actor.itemId,
    color: actor.color === null ? null : ([...actor.color] as [number, number, number]),
    params: [...actor.params],
    transform: actor.transform,
  })));
  return { actors: anchored, links: stampLinks, size, label, copiedAt };
}

// 中文：绕自身角点旋转印章的四分之一圈。
/**
 * Turn a stamp a quarter at a time, about its own corner.
 *
 * The pivot is the origin rather than the middle because the result is
 * re-anchored afterwards anyway: turning about any point and then pushing the
 * lowest corner back to the origin gives the same stamp. Each block turns with
 * the group, exactly as `EditorModel.rotate` turns a selection in place.
 */
export function rotateStamp(stamp: Stamp, quarterTurns: number): Stamp {
  const steps = ((quarterTurns % 4) + 4) % 4;
  if (steps === 0 || stamp.actors.length === 0) return stamp;
  const turned = stamp.actors.map((actor) => ({
    ...actor,
    transform: rotateTransform(actor.transform, steps, [0, 0, 0]),
  }));
  const { actors, size } = reanchor(turned);
  // Links ride along untouched: they are indices, and turning reorders nothing.
  return { ...stamp, actors, size };
}

// 中文：生成粘贴将创建的 actor。
/**
 * The actors a paste would create, with the stamp's corner at `anchor`.
 *
 * `actorId` is deliberately dropped and written as 0: it names a relationship
 * inside the file it came from, and carrying it into another map -- or even
 * into a second copy in the same one -- would point at something that is not
 * there. Duplicating a selection has always made the same choice.
 */
export function stampPlacements(stamp: Stamp, anchor: Cell): NewActor[] {
  return stamp.actors.map((actor) => ({
    itemId: actor.itemId,
    actorId: 0,
    color: actor.color === null ? null : ([...actor.color] as [number, number, number]),
    params: [...actor.params],
    transform: translateTransform(actor.transform, anchor),
  }));
}

// 中文：粘贴锚点处的足迹盒子。
/** The cells a paste at `anchor` would cover, for the outline and the clip. */
export function stampBox(stamp: Stamp, anchor: Cell): CellBox {
  return {
    min: [...anchor],
    max: [anchor[0] + stamp.size[0] - 1, anchor[1] + stamp.size[1] - 1, anchor[2] + stamp.size[2] - 1],
  };
}

// 中文：让印章水平居中、竖直落地的锚点。
/**
 * Where a stamp's corner goes when the cursor is on `cell`.
 *
 * Centred on the pointer horizontally and standing on it vertically, because
 * that is where the eye expects a stamp to be: a copied wall follows the cursor
 * by its middle, and a copied floor lands on the surface under it rather than
 * starting there and growing away.
 */
export function stampAnchor(stamp: Stamp, cell: Cell): Cell {
  return [
    cell[0] - Math.floor((stamp.size[0] - 1) / 2),
    cell[1] - Math.floor((stamp.size[1] - 1) / 2),
    cell[2],
  ];
}

/* -------------------------------------------------------------------------- *
 * Reading one back out of storage.
 * -------------------------------------------------------------------------- */

function triple(value: unknown): [number, number, number] | null {
  if (!Array.isArray(value) || value.length < 3) return null;
  const numbers = value.slice(0, 3).map(Number);
  return numbers.every((axis) => Number.isFinite(axis)) ? [numbers[0], numbers[1], numbers[2]] : null;
}

function cellOf(value: unknown): Cell | null {
  const parsed = triple(value);
  return parsed && parsed.every(Number.isInteger) ? parsed : null;
}

function transformOf(value: unknown): EditorTransform | null {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (raw.mode === 1) {
    const cell = cellOf(raw.cell);
    return cell ? { mode: 1, cell, rotationIndex: (Number(raw.rotationIndex) || 0) & 3 } : null;
  }
  if (raw.mode === 3) {
    const location = triple(raw.location);
    const scale = triple(raw.scale);
    return location && scale ? { mode: 3, location, scale: mode3Scale(scale) } : null;
  }
  if (raw.mode !== 2) return null;
  const location = triple(raw.location);
  const scale = triple(raw.scale);
  const rotation = triple(raw.rotation);
  return location && scale && rotation ? { mode: 2, location, scale, rotation } : null;
}

// 中文：从存储数据重建印章，丢弃无法解析的项。
/**
 * Rebuild a stamp from whatever local storage handed back.
 *
 * Anything that fails to parse is dropped rather than repaired, and the size is
 * recomputed rather than trusted: the stored one is derived data, and a stamp
 * whose declared footprint disagrees with its blocks would draw a paste outline
 * that does not match what lands.
 */
export function sanitizeStamp(value: unknown): Stamp | null {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (!Array.isArray(raw.actors) || raw.actors.length === 0) return null;
  const actors: StampActor[] = [];
  // Indices shift when an actor fails to parse, so the links are remapped
  // through this rather than kept as they were written.
  const moved = new Map<number, number>();
  raw.actors.forEach((entry, original) => {
    const actor = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const transform = transformOf(actor.transform);
    const itemId = Number(actor.itemId);
    if (!transform || !Number.isInteger(itemId) || itemId < 0 || itemId > 0xffff) return;
    const color = actor.color === null ? null : triple(actor.color);
    if (actor.color !== null && !isLinearRgb(color)) return;
    moved.set(original, actors.length);
    actors.push({
      itemId,
      color: color === null ? null : linearRgb(color),
      params: Array.isArray(actor.params) ? actor.params.map(Number).filter((value) => Number.isFinite(value)) : [],
      transform,
    });
  });
  if (actors.length === 0) return null;
  const { actors: anchored, size } = reanchor(actors);
  return {
    actors: anchored,
    links: sanitizeStampLinks(raw.links, moved),
    size,
    label: typeof raw.label === "string" ? raw.label.slice(0, 80) : "",
    copiedAt: Number.isFinite(Number(raw.copiedAt)) ? Number(raw.copiedAt) : 0,
  };
}

/**
 * Rebuild the stamp's links, dropping any that no longer name real actors.
 *
 * Stricter than it looks because this is the one path where the data came from
 * somewhere the app does not control: a link whose main is also its child, or
 * a pair with two partners, would be written straight into a `.data` file.
 */
function sanitizeStampLinks(value: unknown, moved: ReadonlyMap<number, number>): StampLink[] {
  if (!Array.isArray(value)) return [];
  const claimed = new Set<number>();
  const links: StampLink[] = [];
  for (const entry of value) {
    const raw = (typeof entry === "object" && entry !== null ? entry : {}) as Record<string, unknown>;
    const kind = raw.kind === "pair" || raw.kind === "group" ? raw.kind : null;
    const main = moved.get(Number(raw.main));
    if (!kind || main === undefined || claimed.has(main) || !Array.isArray(raw.children)) continue;
    const children: number[] = [];
    for (const child of raw.children) {
      const index = moved.get(Number(child));
      if (index === undefined || index === main || claimed.has(index) || children.includes(index)) break;
      children.push(index);
    }
    if (children.length === 0 || (kind === "pair" && children.length !== 1)) continue;
    claimed.add(main);
    for (const child of children) claimed.add(child);
    links.push({ kind, main, children });
  }
  return links;
}
