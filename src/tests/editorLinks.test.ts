// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  fromMapLinks,
  linkOf,
  pairPartnersOf,
  toMapLinks,
  unlinked,
  withGroup,
  withoutActors,
  type EditorLink,
} from "../editor/links";

const pair = (main: number, partner: number): EditorLink => ({ kind: "pair", main, children: [partner] });
const group = (main: number, children: number[]): EditorLink => ({ kind: "group", main, children });
const orphan = (nodes: number[]): EditorLink => ({ kind: "orphan", nodes });

describe("what has to travel together", () => {
  /**
   * The rule the whole feature turns on: a connect partner has no entry in the
   * build menu, so it cannot be left behind; a group child is an ordinary item
   * and stays where it is.
   */
  it("pulls a pair partner in and leaves a group child alone", () => {
    const links = [pair(1, 2), group(3, [4, 5])];
    expect(pairPartnersOf(links, [1])).toEqual([2]);
    expect(pairPartnersOf(links, [2])).toEqual([1]);
    // Already named, so nothing to add.
    expect(pairPartnersOf(links, [1, 2])).toEqual([]);
    expect(pairPartnersOf(links, [3])).toEqual([]);
    expect(pairPartnersOf(links, [4])).toEqual([]);
  });
});

describe("surviving a deletion", () => {
  it("drops a pair whichever half went", () => {
    expect(withoutActors([pair(1, 2)], new Set([2]))).toEqual([]);
    expect(withoutActors([pair(1, 2)], new Set([1]))).toEqual([]);
  });

  it("keeps only the rooted prefix and marks continuous tail runs as orphaned", () => {
    expect(withoutActors([group(3, [4, 5, 6, 7])], new Set([5])))
      .toEqual([group(3, [4]), orphan([6, 7])]);
    expect(withoutActors([group(3, [4, 5])], new Set([3])))
      .toEqual([orphan([4, 5])]);
    expect(withoutActors([group(3, [4, 5])], new Set([5])))
      .toEqual([group(3, [4])]);
    // Losing the last child takes the group with it: an entry with an empty
    // list is a `TArray` of nothing, which the file has no reason to carry.
    expect(withoutActors([group(3, [4])], new Set([4]))).toEqual([]);
  });

  it("returns the same array when nothing was touched", () => {
    const links = [pair(1, 2), group(3, [4, 5])];
    // Identity, because a group that merely lost a child leaves the length
    // alone -- counting cannot tell the two apart.
    expect(withoutActors(links, new Set([99]))).toBe(links);
    expect(withoutActors(links, new Set([5]))).not.toBe(links);
  });
});

describe("attaching", () => {
  it("replaces rather than merges, so the selection is the group", () => {
    expect(withGroup([group(3, [4, 5])], 3, [5])).toEqual([group(3, [5])]);
    // Order is the route order for a 小兵出生点, so it is kept as given.
    expect(withGroup([], 3, [5, 4])).toEqual([group(3, [5, 4])]);
  });

  it("keeps an omitted continuous tail visible when rebuilding a main", () => {
    expect(withGroup([group(3, [4, 5, 6, 7])], 3, [4]))
      .toEqual([orphan([5, 6, 7]), group(3, [4])]);
  });

  it("moves a child without joining the nodes on either side of it", () => {
    expect(withGroup([group(3, [4, 5, 6])], 7, [5]))
      .toEqual([group(3, [4]), group(7, [5])]);
  });

  it("drops a group left with no children by the move", () => {
    expect(withGroup([group(3, [4])], 6, [4])).toEqual([group(6, [4])]);
  });

  it("takes an actor out of a pair rather than leaving it in two things at once", () => {
    expect(withGroup([pair(1, 2)], 1, [3])).toEqual([group(1, [3])]);
  });

  it("detaches when no children are named", () => {
    expect(withGroup([group(3, [4])], 3, [])).toEqual([]);
    expect(unlinked([pair(1, 2), group(3, [4])], new Set([4]))).toEqual([pair(1, 2)]);
  });

  it("breaks a group before a detached child and keeps the tail ownerless", () => {
    expect(unlinked([group(3, [4, 5, 6])], new Set([5])))
      .toEqual([group(3, [4]), orphan([5, 6])]);
    expect(unlinked([orphan([5, 6])], new Set([5]))).toEqual([]);
  });

  it("finds the link an id is in, from either end", () => {
    const links = [pair(1, 2), group(3, [4])];
    expect(linkOf(links, 2)).toEqual(pair(1, 2));
    expect(linkOf(links, 3)).toEqual(group(3, [4]));
    expect(linkOf([orphan([7, 8])], 8)).toEqual(orphan([7, 8]));
    expect(linkOf(links, 9)).toBeNull();
  });
});

describe("crossing to the file's actor IDs and back", () => {
  const idOf = (actorId: number) => ({ 100: 0, 200: 1, 300: 2, 400: 3, 500: 4, 600: 5 } as Record<number, number>)[actorId];
  const actorIdOf = (id: number) => [100, 200, 300, 400, 500, 600][id];

  it("round-trips", () => {
    const links = { pairs: [[100, 200]] as [number, number][], groups: [{ main: 300, children: [400] }] };
    const read = fromMapLinks(links, idOf);
    expect(read.links).toEqual([pair(0, 1), group(2, [3])]);
    expect(read.dropped).toBe(0);
    expect(toMapLinks(read.links, actorIdOf)).toEqual(links);
  });

  it("drops an entry naming an actor the file does not contain", () => {
    // A dangling `Ord` is a handle the game follows to nothing, so it is
    // dropped on the way in rather than carried and written out again.
    const read = fromMapLinks({ pairs: [[100, 999]], groups: [{ main: 300, children: [400, 888] }] }, idOf);
    expect(read.links).toEqual([group(2, [3])]);
    expect(read.dropped).toBe(2);
  });

  it("preserves resolvable runs after a missing node as ownerless paths", () => {
    const brokenMiddle = fromMapLinks({
      pairs: [],
      groups: [{ main: 100, children: [200, 999, 300, 400] }],
    }, idOf);
    expect(brokenMiddle.links).toEqual([group(0, [1]), orphan([2, 3])]);
    expect(brokenMiddle.dropped).toBe(1);

    const missingMain = fromMapLinks({
      pairs: [],
      groups: [{ main: 999, children: [100, 200, 300] }],
    }, idOf);
    expect(missingMain.links).toEqual([orphan([0, 1, 2])]);
    expect(missingMain.dropped).toBe(1);
  });

  it("refuses to put one actor in two links", () => {
    const read = fromMapLinks({ pairs: [[100, 200], [200, 300]], groups: [] }, idOf);
    expect(read.links).toEqual([pair(0, 1)]);
    expect(read.dropped).toBe(1);
  });

  it("drops a link whose members have no actor ID yet", () => {
    // Zero is what every unconnected block carries, so a link naming it would
    // point at thousands of actors at once.
    expect(toMapLinks([pair(0, 1)], () => 0)).toEqual({ pairs: [], groups: [] });
  });

  it("never writes editor-only ownerless paths", () => {
    expect(toMapLinks([group(0, [1]), orphan([2, 3])], actorIdOf)).toEqual({
      pairs: [],
      groups: [{ main: 100, children: [200] }],
    });
  });
});
