// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { EditorActor } from "../editor/actors";
import type { Cell } from "../editor/cells";
import {
  EditorModel,
  type ProjectedActorInput,
  type ProjectedLinkInput,
} from "../editor/model";
import { encodeOverlay } from "../editor/overlay";

const GRID = { x: 128, y: 128, z: 128 };

function grid(
  cell: Cell,
  itemId = 1,
  color: [number, number, number] | null = [255, 255, 255],
): Omit<EditorActor, "id"> {
  return {
    itemId,
    actorId: 0,
    color,
    params: [],
    transform: { mode: 1, cell, rotationIndex: 0 },
  };
}

function free(cell: Cell, itemId = 7): Omit<EditorActor, "id"> {
  return {
    itemId,
    actorId: 0,
    color: null,
    params: [],
    transform: {
      mode: 2,
      location: [cell[0] * 100 + 50, cell[1] * 100 + 50, cell[2] * 100],
      scale: [1, 1, 1],
      rotation: [0, 0, 0],
    },
  };
}

function projected(
  stableKey: string,
  ownerId: string,
  actor: Omit<EditorActor, "id">,
): ProjectedActorInput {
  return { stableKey, ownerId, actor };
}

function modelOf(actors: Omit<EditorActor, "id">[] = []): EditorModel {
  const { buffer } = encodeOverlay(actors.map((actor, id) => ({ ...actor, id })));
  return new EditorModel(buffer, GRID);
}

describe("EditorModel authoring projections", () => {
  it("reconciles visible actors and links while preserving stable ids", () => {
    const model = modelOf([grid([0, 0, 0])]);
    const persistedBefore = {
      savedActors: model.savedActors(),
      counts: model.counts(),
      dirty: model.dirty,
      plan: model.plan(),
      contentRevision: model.contentRevision,
      persistentRevisionSequence: model.persistentRevisionSequence,
      historyCursor: model.historyCursor,
      historyStateToken: model.historyStateToken,
      historyTimeline: model.historyTimeline,
    };
    const links: ProjectedLinkInput[] = [{
      kind: "group",
      mainStableKey: "instance-a/root",
      childStableKeys: ["instance-a/child"],
    }];

    expect(model.reconcileProjectedActors([
      projected("instance-a/root", "instance-a", grid([4, 5, 6], 121, [1, 2, 3])),
      projected("instance-a/child", "instance-a", grid([5, 5, 6], 10)),
    ], links)).toBe(true);

    const rootId = model.projectedActorId("instance-a/root")!;
    const childId = model.projectedActorId("instance-a/child")!;
    expect(rootId).toBeGreaterThan(model.source.count);
    expect(childId).not.toBe(rootId);
    expect(model.projectedActorIds()).toEqual([rootId, childId]);
    expect(model.projectedActorIds("instance-a")).toEqual([rootId, childId]);
    expect(model.projectedActorIds("another-owner")).toEqual([]);
    expect(model.projectedStableKey(rootId)).toBe("instance-a/root");
    expect(model.projectedOwnerId(rootId)).toBe("instance-a");
    expect(model.isProjectedActor(rootId)).toBe(true);
    expect(model.actor(rootId)?.itemId).toBe(121);
    expect(model.actors().map((actor) => actor.id)).toEqual([0, rootId, childId]);
    expect(model.overlayActors().map((actor) => actor.id)).toEqual([rootId, childId]);
    expect(model.links).toEqual([{ kind: "group", main: rootId, children: [childId] }]);

    const firstDelta = model.drainDelta();
    expect(firstDelta?.actors.map((change) => change.id)).toEqual([rootId, childId]);
    expect(firstDelta?.links?.after).toEqual(model.links);

    expect(model.savedActors()).toEqual(persistedBefore.savedActors);
    expect(model.counts()).toEqual(persistedBefore.counts);
    expect(model.dirty).toBe(persistedBefore.dirty);
    expect(model.plan()).toEqual(persistedBefore.plan);
    expect(model.contentRevision).toBe(persistedBefore.contentRevision);
    expect(model.persistentRevisionSequence).toBe(persistedBefore.persistentRevisionSequence);
    expect(model.historyCursor).toBe(persistedBefore.historyCursor);
    expect(model.historyStateToken).toEqual(persistedBefore.historyStateToken);
    expect(model.historyTimeline).toEqual(persistedBefore.historyTimeline);

    expect(model.reconcileProjectedActors([
      projected("instance-a/root", "instance-a", grid([8, 9, 10], 63, [9, 8, 7])),
      projected("instance-a/child", "instance-a", grid([5, 5, 6], 10)),
    ], links)).toBe(true);
    expect(model.projectedActorId("instance-a/root")).toBe(rootId);
    expect(model.actor(rootId)).toMatchObject({
      id: rootId,
      itemId: 63,
      color: [9, 8, 7],
      transform: { mode: 1, cell: [8, 9, 10], rotationIndex: 0 },
    });
    expect(model.drainDelta()?.actors.map((change) => change.id)).toEqual([rootId]);

    const revision = model.revision;
    expect(model.reconcileProjectedActors([
      projected("instance-a/root", "instance-a", grid([8, 9, 10], 63, [9, 8, 7])),
      projected("instance-a/child", "instance-a", grid([5, 5, 6], 10)),
    ], links)).toBe(false);
    expect(model.revision).toBe(revision);
    expect(model.drainDelta()).toBeNull();
  });

  it("indexes projected actors without taking persistent occupancy", () => {
    const model = modelOf([grid([4, 4, 4])]);
    model.reconcileProjectedActors([
      projected("compact", "owner", grid([4, 4, 4], 121)),
      projected("free", "owner", free([4, 4, 4])),
    ]);
    const compactId = model.projectedActorId("compact")!;
    const freeId = model.projectedActorId("free")!;

    expect(model.occupantAt([4, 4, 4])).toBe(0);
    expect(model.idsInCells([[4, 4, 4]])).toEqual([0, compactId, freeId].sort((a, b) => a - b));
    const cursor = model.regionActorCursor({ min: [4, 4, 4], max: [4, 4, 4] });
    expect(cursor.take(cursor.totalUnits)).toEqual([0, compactId, freeId].sort((a, b) => a - b));

    model.reconcileProjectedActors([
      projected("compact", "owner", grid([7, 4, 4], 121)),
      projected("free", "owner", free([4, 4, 4])),
    ]);
    expect(model.idsInCells([[4, 4, 4]])).toEqual([0, freeId].sort((a, b) => a - b));
    expect(model.idsInCells([[7, 4, 4]])).toEqual([compactId]);

    // A projection-only cell remains available to native placement. Both
    // actors stay pickable afterwards, but only the persistent one occupies it.
    const placed = model.place({
      cell: [7, 4, 4],
      itemId: 10,
      rotationIndex: 0,
      color: null,
    })!;
    expect(model.occupantAt([7, 4, 4])).toBe(placed);
    expect(model.idsInCells([[7, 4, 4]])).toEqual([placed, compactId].sort((a, b) => a - b));

    model.reconcileProjectedActors([]);
    expect(model.idsInCells([[4, 4, 4]])).toEqual([0]);
    expect(model.idsInCells([[7, 4, 4]])).toEqual([placed]);
  });

  it("keeps projected ids read-only across every ordinary edit path", () => {
    const model = modelOf([]);
    const projectedLinks: ProjectedLinkInput[] = [{
      kind: "pair",
      mainStableKey: "main",
      childStableKeys: ["partner"],
    }];
    model.reconcileProjectedActors([
      projected("main", "instance", grid([10, 10, 10], 7, [10, 20, 30])),
      projected("partner", "instance", free([11, 10, 10], 7)),
    ], projectedLinks);
    model.drainDelta();
    const mainId = model.projectedActorId("main")!;
    const partnerId = model.projectedActorId("partner")!;
    const mainBefore = model.actor(mainId);
    const partnerBefore = model.actor(partnerId);
    const persistentBefore = {
      counts: model.counts(),
      dirty: model.dirty,
      contentRevision: model.contentRevision,
      plan: model.plan(),
      historyCursor: model.historyCursor,
      historyStateToken: model.historyStateToken,
    };

    expect(model.paint([mainId], [1, 2, 3])).toBe(false);
    expect(model.setParams([mainId], [123])).toBe(false);
    expect(model.setItem([mainId], 63)).toBe(false);
    expect(model.move([mainId], [1, 0, 0])).toBe(false);
    expect(model.moveTo(mainId, [20, 20, 20])).toBe(false);
    expect(model.rotate([mainId], 1)).toBe(false);
    expect(model.flip([mainId, partnerId], 0)).toBe(false);
    expect(model.replaceTransform(mainId, { mode: 1, cell: [2, 2, 2], rotationIndex: 0 })).toBe(false);
    expect(model.nudge([mainId], [25, 0, 0])).toBe(false);
    expect(model.spin([partnerId], [0, 0, 0, 1])).toBe(false);
    expect(model.rescale([partnerId], [2, 2, 2])).toBe(false);
    expect(model.erase([mainId])).toBe(false);
    expect(model.duplicate([mainId], [1, 0, 0])).toEqual([]);
    expect(model.connect(mainId, [partnerId])).toBe(false);
    expect(model.disconnect([mainId])).toBe(false);
    expect(model.transaction("不得晋升投影", (draft) => {
      draft.set(mainId, { ...mainBefore!, color: [200, 201, 202] });
      draft.link([{ kind: "group", main: mainId, children: [partnerId] }]);
    })).toBe(false);

    expect(model.actor(mainId)).toEqual(mainBefore);
    expect(model.actor(partnerId)).toEqual(partnerBefore);
    expect(model.links).toEqual([{ kind: "pair", main: mainId, children: [partnerId] }]);
    expect(model.counts()).toEqual(persistentBefore.counts);
    expect(model.dirty).toBe(persistentBefore.dirty);
    expect(model.contentRevision).toBe(persistentBefore.contentRevision);
    expect(model.plan()).toEqual(persistentBefore.plan);
    expect(model.historyCursor).toBe(persistentBefore.historyCursor);
    expect(model.historyStateToken).toEqual(persistentBefore.historyStateToken);
    expect(model.drainDelta()).toBeNull();
  });

  it("keeps projected selection outside history and prunes it on removal", () => {
    const model = modelOf([grid([0, 0, 0])]);
    expect(model.move([0], [1, 0, 0])).toBe(true);
    expect(model.undo()).toBe(true);
    expect(model.canRedo).toBe(true);
    model.reconcileProjectedActors([
      projected("selected", "instance", grid([3, 3, 3])),
    ]);
    model.drainDelta();
    const id = model.projectedActorId("selected")!;
    const cursorBeforeSelection = model.historyCursor;
    const tokenBeforeSelection = model.historyStateToken;

    model.select([id]);
    expect(model.selection).toEqual([id]);
    expect(model.isSelected(id)).toBe(true);
    expect(model.historyCursor).toBe(cursorBeforeSelection);
    expect(model.historyStateToken).toEqual(tokenBeforeSelection);
    expect(model.canRedo).toBe(true);
    model.drainDelta();

    // Traversing persistent history leaves the projected selection alone.
    expect(model.redo()).toBe(true);
    expect(model.actor(0)?.transform).toEqual({ mode: 1, cell: [1, 0, 0], rotationIndex: 0 });
    expect(model.selection).toEqual([id]);
    const cursorBeforeRemoval = model.historyCursor;
    const tokenBeforeRemoval = model.historyStateToken;

    expect(model.reconcileProjectedActors([])).toBe(true);
    expect(model.actor(id)).toBeNull();
    expect(model.projectedActorId("selected")).toBeNull();
    expect(model.projectedStableKey(id)).toBeNull();
    expect(model.projectedOwnerId(id)).toBeNull();
    expect(model.selection).toEqual([]);
    expect(model.historyCursor).toBe(cursorBeforeRemoval);
    expect(model.historyStateToken).toEqual(tokenBeforeRemoval);
    expect(model.drainDelta()?.selection).toEqual({ before: [id], after: [] });

    // Removed projection handles remain reserved and can never be promoted to
    // a persistent added actor by a stale UI transaction.
    expect(model.transaction("stale projected id", (draft) => {
      draft.set(id, { ...grid([9, 9, 9]), id });
    })).toBe(false);
    expect(model.actor(id)).toBeNull();
    expect(model.counts()).toEqual({ added: 0, removed: 0, modified: 1, total: 1 });

    // Stable keys retain an opaque id tombstone while absent. Undoing an
    // instance deletion or repairing a broken reference can therefore restore
    // the same viewport handle without ever making that handle persistent.
    expect(model.reconcileProjectedActors([
      projected("selected", "instance", grid([4, 4, 4])),
    ])).toBe(true);
    expect(model.projectedActorId("selected")).toBe(id);
  });

  it("rejects invalid reconciliations atomically without consuming ids", () => {
    const model = modelOf([]);
    model.reconcileProjectedActors([
      projected("existing", "owner", grid([1, 1, 1])),
    ]);
    const existingId = model.projectedActorId("existing")!;
    model.drainDelta();
    const revision = model.revision;
    const actor = model.actor(existingId);
    const token = model.historyStateToken;

    expect(() => model.reconcileProjectedActors([
      projected("existing", "owner", grid([2, 2, 2])),
      projected("existing", "owner", grid([3, 3, 3])),
    ])).toThrow(/Duplicate projected actor stableKey/);
    expect(() => model.reconcileProjectedActors([
      projected("existing", "owner", grid([2, 2, 2])),
      projected("candidate", "owner", grid([3, 3, 3])),
    ], [{
      kind: "group",
      mainStableKey: "candidate",
      childStableKeys: ["missing"],
    }])).toThrow(/references missing actor/);

    expect(model.projectedActorIds()).toEqual([existingId]);
    expect(model.actor(existingId)).toEqual(actor);
    expect(model.revision).toBe(revision);
    expect(model.historyStateToken).toEqual(token);
    expect(model.drainDelta()).toBeNull();

    model.reconcileProjectedActors([
      projected("existing", "owner", grid([1, 1, 1])),
      projected("candidate", "owner", grid([3, 3, 3])),
    ]);
    expect(model.projectedActorId("candidate")).toBe(existingId + 1);
  });
});
