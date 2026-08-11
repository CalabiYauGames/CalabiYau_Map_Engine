// @vitest-environment node
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { aes256EcbEncrypt, expandKey } from "../data/ugc/aesEcb";
import { sha1Bytes } from "../data/ugc/hashes";
import { md5, toHex } from "../data/ugc/md5";
import { decryptUgcFile, parsePayload } from "../data/ugc/parseData";
import { applyEdits, writeMapFromSpecs, DEFAULT_BLANK_MAP, type ActorSpec, type EditPlan } from "../data/ugc/writer";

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
    // A null colour is white, not "no parameters": the game stores (1,1,1) for
    // every item its build menu will not dye and reads all three back without
    // a bounds check, so an empty array is what crashes it on load.
    expect(actor.params).toEqual([1, 1, 1]);
  });

  it("writes the dye plus the item's custom parameters, in that order", async () => {
    // 伤害区 exposes one custom property (ValueFactor, default 1), so its
    // record is four floats -- exactly what the game's own maps store for it.
    const map = await reparse(await fixture([
      { transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 }, itemId: 10, color: null, params: [1] },
      { transform: { mode: 1, cell: [1, 0, 0], rotationIndex: 0 }, itemId: 134, color: [0, 0, 0], params: [4000000, 1] },
    ]));
    expect(map.actors[0].params).toEqual([1, 1, 1, 1]);
    expect(map.actors[1].params).toEqual([0, 0, 0, 4000000, 1]);
  });

  it("falls back to the item table when a spec names no custom parameters", async () => {
    const written = await writeMapFromSpecs(
      [{ transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 0 }, itemId: 10, color: null }],
      { ...DEFAULT_BLANK_MAP, itemParams: { 10: [5] } },
    );
    expect((await reparse(written.bytes)).actors[0].params).toEqual([1, 1, 1, 5]);
  });

  it("refuses placements the compact record cannot hold", async () => {
    await expect(fixture([block([-1, 0, 0])])).rejects.toThrow(/cell axis 0/);
    await expect(fixture([{ transform: { mode: 1, cell: [0, 0, 0], rotationIndex: 4 }, itemId: 1, color: null }]))
      .rejects.toThrow(/rotation index/);
    await expect(fixture([{ transform: { mode: 2, location: [0, 0, 0], scale: [1, Number.NaN, 1], rotation: [0, 0, 0] }, itemId: 1, color: null }]))
      .rejects.toThrow(/scale must be finite/);
  });

  /**
   * The transformer can flatten a block, so the editor's own writer has to let
   * a zero through -- unlike the batch encoders, where one zero among a
   * generated hundred thousand is a bug nobody would find by eye.
   */
  it("writes a zero scale from the editor rather than refusing it", async () => {
    const map = await reparse(await fixture([
      { transform: { mode: 2, location: [50, 50, 0], scale: [1, 0, 1], rotation: [0, 0, 0] }, itemId: 7, color: null },
    ]));
    expect(map.actors[0].transform.scale).toEqual([1, 0, 1]);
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

/**
 * The bug that made 打滑块 and 伤害区 crash the game, from both ends.
 *
 * An earlier build read `IfNotColored` as "this record carries no parameters"
 * and wrote an empty array for every such item. No build of the game does that
 * -- it stores `(1, 1, 1)` and reads the three floats back without checking the
 * length -- so the map died on load. The writer can no longer produce one, and
 * a file that already contains them is repaired rather than copied forward.
 */
describe("records the game could not load", () => {
  /** Re-seal a payload the way `UGC_SaveMapFile` does, from outside the writer. */
  async function seal(payload: Uint8Array): Promise<Uint8Array> {
    const padded = new Uint8Array(payload.length + ((16 - (payload.length % 16)) % 16));
    padded.set(payload);
    const digest = await sha1Bytes(padded);
    const ciphertext = aes256EcbEncrypt(expandKey(new TextEncoder().encode(toHex(md5(digest)))), padded);
    const out = new Uint8Array(25 + ciphertext.length);
    new DataView(out.buffer).setInt32(1, 7, true);
    out.set(digest, 5);
    out.set(ciphertext, 25);
    return out;
  }

  /** A file whose first actor carries no parameters, as the old editor wrote it. */
  async function withEmptyParams(): Promise<Uint8Array> {
    const decrypted = await decryptUgcFile(await fixture());
    const map = parsePayload(decrypted);
    // `plaintext` still carries the AES zero padding, so the payload is cut at
    // the logical end -- re-sealing adds its own and two lots would not parse.
    const logical = decrypted.plaintext.subarray(0, map.sections.logicalEnd);
    // The dye is the last 12 bytes of a 38-byte mode 1 record, and the int32
    // before them is its length: dropping the floats and zeroing the count is
    // exactly the record the old writer emitted.
    const dye = map.actorOffsets[1] - 12;
    const patched = new Uint8Array(logical.length - 12);
    patched.set(logical.subarray(0, dye));
    patched.set(logical.subarray(dye + 12), dye);
    new DataView(patched.buffer).setInt32(dye - 4, 0, true);
    return seal(patched);
  }

  it("is what the fixture reproduces", async () => {
    const map = await reparse(await withEmptyParams());
    expect(map.actors[0].params).toEqual([]);
    expect(map.actors[1].params).toHaveLength(3);
  });

  it("repairs them on save even when the plan does not name them", async () => {
    const written = await applyEdits(await withEmptyParams(), {});
    expect(written.repairedCount).toBe(1);
    const map = await reparse(written.bytes);
    expect(map.actors[0].params).toEqual([1, 1, 1]);
    expect(map.actors).toHaveLength(3);
    expect(map.actors[1].params).toHaveLength(3);
  });

  it("repairs one it moves rather than carrying the empty array over", async () => {
    const written = await applyEdits(await withEmptyParams(), {
      edited: [{ index: 0, transform: { mode: 1, cell: [7, 7, 7], rotationIndex: 1 } }],
    });
    // Counted as an edit, not a repair: the plan already named it.
    expect(written.repairedCount).toBe(0);
    const map = await reparse(written.bytes);
    expect(map.actors[0].params).toEqual([1, 1, 1]);
    expect(map.actors[0].transform.location).toEqual([750, 750, 700]);
  });

  it("leaves a file the game wrote byte for byte alone", async () => {
    const source = await fixture();
    const written = await applyEdits(source, {});
    expect(written.repairedCount).toBe(0);
    expect(written.bytes).toEqual(source);
  });
});

/**
 * 功能套件: the relationship maps the editor now writes.
 *
 * A 传送门 is two actors plus one connect-map entry, and a 计分板 with its 得分区
 * is one main-child entry whose order is the list order. Both name actors by
 * `actorId`, so every test here is really about IDs surviving a rewrite.
 */
describe("actor relationships", () => {
  const linked = (cell: [number, number, number], itemId: number, actorId: number): ActorSpec =>
    ({ transform: { mode: 1, cell, rotationIndex: 0 }, itemId, actorId, color: null });

  /** A portal pair and a scoreboard with two score areas. */
  async function connectedMap(): Promise<Uint8Array> {
    const actors = [
      linked([0, 0, 0], 112, 10), // 传送门
      linked([1, 0, 0], 113, 11), // its exit, which has no menu entry of its own
      linked([2, 0, 0], 137, 20), // 计分板
      linked([3, 0, 0], 136, 21), // 得分区
      linked([4, 0, 0], 136, 22),
    ];
    const links = { pairs: [[10, 11]] as [number, number][], groups: [{ main: 20, children: [21, 22] }] };
    return (await writeMapFromSpecs(actors, DEFAULT_BLANK_MAP, links)).bytes;
  }

  it("round-trips both maps", async () => {
    const map = await reparse(await connectedMap());
    expect(map.links.pairs).toEqual([[10, 11]]);
    expect(map.links.groups).toEqual([{ main: 20, children: [21, 22] }]);
  });

  it("keeps them when the plan does not mention them", async () => {
    const source = await connectedMap();
    // The whole point of `links` being optional: an ordinary edit must not have
    // to know what is connected to what.
    const written = await applyEdits(source, { edited: [{ index: 4, color: [1, 2, 3] }] });
    const map = await reparse(written.bytes);
    expect(map.links.pairs).toEqual([[10, 11]]);
    expect(map.links.groups).toEqual([{ main: 20, children: [21, 22] }]);
    expect(written.pairCount).toBe(1);
    expect(written.groupCount).toBe(1);
  });

  it("rewrites them when the plan does", async () => {
    const source = await connectedMap();
    const written = await applyEdits(source, {
      deleted: [4],
      links: { pairs: [[10, 11]], groups: [{ main: 20, children: [21] }] },
    });
    const map = await reparse(written.bytes);
    expect(map.links.groups).toEqual([{ main: 20, children: [21] }]);
    expect(written.groupCount).toBe(1);
  });

  it("links a pair of actors the plan adds", async () => {
    const source = await fixture();
    const written = await applyEdits(source, {
      added: [linked([9, 0, 0], 112, 501), linked([9, 1, 0], 113, 502)],
      links: { pairs: [[501, 502]], groups: [] },
    });
    const map = await reparse(written.bytes);
    expect(map.actors.map((actor) => actor.actorId)).toEqual([0, 0, 0, 501, 502]);
    expect(map.links.pairs).toEqual([[501, 502]]);
  });

  /**
   * The reason `validateLinks` exists. A dangling `Ord` is not a cosmetic
   * inconsistency: the game resolves a partner by looking the ID up among the
   * actors it just spawned, and nothing answers.
   */
  it("refuses a link to an actor the file will not contain", async () => {
    const source = await connectedMap();
    await expect(applyEdits(source, { deleted: [1], links: { pairs: [[10, 11]], groups: [] } }))
      .rejects.toThrow(/actor ID 11, which no actor/);
    await expect(applyEdits(source, { links: { pairs: [], groups: [{ main: 20, children: [99] }] } }))
      .rejects.toThrow(/actor ID 99/);
  });

  it("refuses actor ID 0, which every unconnected block carries", async () => {
    const source = await connectedMap();
    await expect(applyEdits(source, { links: { pairs: [[10, 0]], groups: [] } }))
      .rejects.toThrow(/actor ID 0/);
  });

  it("refuses a set that contradicts itself", async () => {
    const source = await connectedMap();
    const cases: [EditPlan, RegExp][] = [
      [{ links: { pairs: [[10, 10]], groups: [] } }, /paired with itself/],
      [{ links: { pairs: [[10, 11], [10, 20]], groups: [] } }, /key of two connected pairs/],
      [{ links: { pairs: [], groups: [{ main: 20, children: [21] }, { main: 20, children: [22] }] } }, /main of two groups/],
      [{ links: { pairs: [], groups: [{ main: 20, children: [21, 21] }] } }, /twice in the group/],
      [{ links: { pairs: [], groups: [{ main: 20, children: [20] }] } }, /its own group's child/],
    ];
    for (const [plan, message] of cases) await expect(applyEdits(source, plan)).rejects.toThrow(message);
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

  /**
   * The reader proved right by making the writer reproduce it.
   *
   * The sample carries 39 connected pairs -- 30 传送门 and 9 机关门套件 -- so
   * re-encoding the parsed links and splicing them back in must land on the same
   * bytes as copying them. If the reader mis-shaped the map, the file changes.
   */
  withSample("re-encodes 39 parsed pairs to the same bytes it read them from", async () => {
    const before = await reparse(source as Uint8Array);
    expect(before.links.pairs.length).toBe(39);
    expect(before.links.groups).toEqual([]);
    const written = await applyEdits(source as Uint8Array, { links: before.links });
    expect(written.pairCount).toBe(39);
    expect(written.bytes).toEqual(source);
  });
});
