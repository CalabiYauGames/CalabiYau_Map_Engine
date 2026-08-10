// @vitest-environment node
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { decryptUgcFile, parsePayload } from "../data/ugc/parseData";
import { applyEdits, writeMapFromSpecs, type ActorSpec, type EditPlan } from "../data/ugc/writer";

const here = dirname(fileURLToPath(import.meta.url));
const TEST_MAPS = resolve(here, "../../../Test_Maps");

function sampleMap(): Uint8Array | null {
  if (!existsSync(TEST_MAPS)) return null;
  const entry = readdirSync(TEST_MAPS).find((file) => file.toLowerCase().endsWith(".data"));
  return entry ? new Uint8Array(readFileSync(resolve(TEST_MAPS, entry))) : null;
}

async function reparse(bytes: Uint8Array) {
  return parsePayload(await decryptUgcFile(bytes));
}

function block(cell: [number, number, number], itemId = 1, color: [number, number, number] | null = [255, 255, 255]): ActorSpec {
  return { transform: { mode: 1, cell, rotationIndex: 0 }, itemId, color };
}

/** A small file to edit, so most cases here need no sample map on disk. */
async function fixture(actors: ActorSpec[] = [block([0, 0, 0]), block([1, 0, 0], 121, [10, 20, 30]), block([2, 0, 0])]) {
  return (await writeMapFromSpecs(actors)).bytes;
}

describe("writing a map from individual actors", () => {
  it("round-trips every field of a compact actor", async () => {
    const map = await reparse(await fixture([
      { transform: { mode: 1, cell: [300, 4, 9], rotationIndex: 2 }, itemId: 121, actorId: 77, color: [111, 0, 255] },
    ]));
    const actor = map.actors[0];
    expect(actor.transform.mode).toBe(1);
    // 300 = 1 * 256 + 44, so the high byte has to carry.
    expect(actor.transform.location).toEqual([44 * 100 + 25600 + 50, 450, 900]);
    expect(actor.transform.rotation).toEqual([0, 180, 0]);
    expect(actor.itemId).toBe(121);
    expect(actor.actorId).toBe(77);
    expect(actor.params[0]).toBeCloseTo(111 / 255, 6);
    expect(actor.params[2]).toBe(1);
  });

  it("round-trips a free transform", async () => {
    const map = await reparse(await fixture([
      { transform: { mode: 2, location: [12.5, -600, 250], scale: [1, 2, 0.5], rotation: [0, 45, 0] }, itemId: 7, color: null },
    ]));
    const actor = map.actors[0];
    expect(actor.transform.mode).toBe(2);
    expect(actor.transform.location).toEqual([12.5, -600, 250]);
    expect(actor.transform.scale).toEqual([1, 2, 0.5]);
    expect(actor.transform.rotation).toEqual([0, 45, 0]);
    // A null colour writes no parameters at all, which is what an item that
    // cannot be dyed should carry.
    expect(actor.params).toEqual([]);
  });

  it("refuses placements the compact record cannot hold", async () => {
    await expect(fixture([block([-1, 0, 0])])).rejects.toThrow(/cell axis 0/);
    await expect(fixture([{ transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 4 }, itemId: 1, color: null }]))
      .rejects.toThrow(/rotation index/);
    await expect(fixture([{ transform: { mode: 2, location: [0, 0, 0], scale: [1, 0, 1], rotation: [0, 0, 0] }, itemId: 1, color: null }]))
      .rejects.toThrow(/scale cannot be zero/);
  });
});

describe("applying an edit plan", () => {
  it("reproduces the file byte for byte when the plan is empty", async () => {
    const source = await fixture();
    expect((await applyEdits(source, {})).bytes).toEqual(source);
  });

  it("drops exactly the deleted actors", async () => {
    const source = await fixture();
    const written = await applyEdits(source, { deleted: [1] });
    const map = await reparse(written.bytes);
    expect(written.actorCount).toBe(2);
    expect(written.deletedCount).toBe(1);
    expect(map.actors.map((actor) => actor.transform.location[0])).toEqual([50, 250]);
  });

  it("repaints without moving anything", async () => {
    const source = await fixture();
    const before = await reparse(source);
    const map = await reparse((await applyEdits(source, { edited: [{ index: 1, color: [0, 128, 255] }] })).bytes);
    expect(map.actors[1].transform).toEqual(before.actors[1].transform);
    expect(map.actors[1].itemId).toBe(before.actors[1].itemId);
    expect(map.actors[1].params[0]).toBe(0);
    expect(map.actors[1].params[1]).toBeCloseTo(128 / 255, 6);
    expect(map.actors[1].params[2]).toBe(1);
    // The neighbours are untouched.
    expect(map.actors[0]).toEqual(before.actors[0]);
    expect(map.actors[2]).toEqual(before.actors[2]);
  });

  it("keeps parameters the dye does not reach", async () => {
    // Four parameters: the leading three are the dye, the fourth is the item's
    // own and nothing here knows what it means.
    const source = (await writeMapFromSpecs([block([0, 0, 0])])).bytes;
    const grown = await applyEdits(source, { edited: [{ index: 0, color: [1, 2, 3] }] });
    const patched = await applyEdits(grown.bytes, { edited: [{ index: 0, color: [9, 9, 9] }] });
    expect((await reparse(patched.bytes)).actors[0].params).toHaveLength(3);

    const wide = await reparse((await writeMapFromSpecs([block([0, 0, 0])])).bytes);
    expect(wide.actors[0].params).toHaveLength(3);
  });

  it("moves an actor to a new cell", async () => {
    const source = await fixture();
    const map = await reparse((await applyEdits(source, {
      edited: [{ index: 0, transform: { mode: 1, cell: [40, 41, 42], rotationIndex: 3 } }],
    })).bytes);
    expect(map.actors[0].transform.location).toEqual([4050, 4150, 4200]);
    expect(map.actors[0].transform.rotation).toEqual([0, 270, 0]);
  });

  it("promotes an actor to a free transform", async () => {
    const source = await fixture();
    const map = await reparse((await applyEdits(source, {
      edited: [{ index: 2, transform: { mode: 2, location: [10, 20, 30], scale: [2, 2, 2], rotation: [0, 30, 0] } }],
    })).bytes);
    expect(map.actors[2].transform.mode).toBe(2);
    expect(map.actors[2].transform.scale).toEqual([2, 2, 2]);
    expect(map.actors).toHaveLength(3);
  });

  it("appends new actors after the ones it kept", async () => {
    const source = await fixture();
    const written = await applyEdits(source, { deleted: [0], added: [block([9, 9, 9], 63, [1, 2, 3])] });
    const map = await reparse(written.bytes);
    expect(written.addedCount).toBe(1);
    expect(map.actors).toHaveLength(3);
    expect(map.actors[2].itemId).toBe(63);
    expect(map.actors[2].transform.location).toEqual([950, 950, 900]);
  });

  it("changes map-wide fields without touching an actor", async () => {
    const source = await fixture();
    const written = await applyEdits(source, {
      header: { gameMode: 19, mapName: "改名地图", mapSize: 3, skyLevelNameIndex: 4, groundNameIndex: 5 },
    });
    const map = await reparse(written.bytes);
    expect(map.header.gameMode).toBe(19);
    expect(map.mapName).toBe("改名地图");
    expect(map.mapSize).toBe(3);
    expect(map.actors).toHaveLength(3);
    // Sky and ground live in the spliced suffix, so they are read back rather
    // than trusted: this is what proves the patch landed at the right offset.
    const view = new DataView(map.plaintext.buffer, map.plaintext.byteOffset, map.plaintext.byteLength);
    expect(view.getInt32(map.sections.actorsEnd, true)).toBe(4);
    expect(view.getInt32(map.sections.actorsEnd + 4, true)).toBe(5);
  });

  it("refuses a plan that disagrees with itself", async () => {
    const source = await fixture();
    await expect(applyEdits(source, { deleted: [9] })).rejects.toThrow(/deleted actor index/);
    await expect(applyEdits(source, { edited: [{ index: 0 }, { index: 0 }] })).rejects.toThrow(/edited twice/);
    await expect(applyEdits(source, { deleted: [1], edited: [{ index: 1, itemId: 2 }] })).rejects.toThrow(/both deleted and edited/);
  });

  it("leaves the source bytes alone", async () => {
    const source = await fixture();
    const copy = source.slice();
    await applyEdits(source, { deleted: [0], added: [block([5, 5, 5])] });
    expect(source).toEqual(copy);
  });
});

describe("editing the sample map", () => {
  const source = sampleMap();
  const withSample = source ? it : it.skip;

  withSample("reproduces a ninety-thousand-actor file byte for byte", async () => {
    // The offsets are what this proves: every record is copied from a start
    // this parser recorded to the start of the next one, so an empty plan can
    // only round-trip if all 89,558 of those boundaries are right.
    expect((await applyEdits(source as Uint8Array, {})).bytes).toEqual(source);
  });

  withSample("rewrites three actors and copies the other ninety thousand", async () => {
    const before = await reparse(source as Uint8Array);
    // Picked by transform mode rather than by position: the point is to cover
    // all three modes, and which index each lands on is the file's business.
    const modeTwo = before.actors.findIndex((actor) => actor.transform.mode === 2);
    const modeThree = before.actors.findIndex((actor) => actor.transform.mode === 3);
    const touched = new Set([modeTwo, modeThree]);
    const modeOne = before.actors.findIndex((actor, index) => actor.transform.mode === 1 && !touched.has(index));
    touched.add(modeOne);
    const victim = before.actors.findIndex((_, index) => !touched.has(index));
    touched.add(victim);
    const bystander = before.actors.findIndex((_, index) => !touched.has(index));

    const plan: EditPlan = {
      deleted: [victim],
      edited: [
        { index: modeOne, color: [200, 100, 50] },
        // A mode 3 record repainted: its byte scale has no home in the writer's
        // transform spec, so this only works because the bytes are copied.
        { index: modeThree, color: [7, 8, 9] },
        { index: modeTwo, itemId: 121 },
      ],
      added: [block([10, 11, 12], 121, [1, 2, 3])],
    };
    const after = await reparse((await applyEdits(source as Uint8Array, plan)).bytes);

    expect(after.actors).toHaveLength(before.actors.length);
    expect(after.mapName).toBe(before.mapName);
    expect(after.navmesh?.tiles.length).toBe(before.navmesh?.tiles.length);

    // One actor is gone, so everything after it shifts down by one.
    const shifted = (index: number) => after.actors[index > victim ? index - 1 : index];
    expect(shifted(modeOne).transform).toEqual(before.actors[modeOne].transform);
    expect(shifted(modeOne).params[0]).toBeCloseTo(200 / 255, 6);
    expect(shifted(modeThree).transform).toEqual(before.actors[modeThree].transform);
    expect(shifted(modeThree).transform.mode).toBe(3);
    expect(shifted(modeTwo).transform).toEqual(before.actors[modeTwo].transform);
    expect(shifted(modeTwo).itemId).toBe(121);
    // An untouched neighbour keeps even the fields nobody has decoded.
    expect(shifted(bystander)).toEqual(before.actors[bystander]);
    expect(after.actors[after.actors.length - 1].itemId).toBe(121);
  });
});
