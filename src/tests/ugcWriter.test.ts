// @vitest-environment node
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { decryptUgcFile, parsePayload } from "../data/ugc/parseData";
import { appendBlocks, buildBlankMap, DEFAULT_BLANK_MAP, type BlockBatch, type BoxBatch, type PlateBatch } from "../data/ugc/writer";

const here = dirname(fileURLToPath(import.meta.url));
const TEST_MAPS = resolve(here, "../../../Test_Maps");

function sampleMap(): Uint8Array | null {
  if (!existsSync(TEST_MAPS)) return null;
  const entry = readdirSync(TEST_MAPS).find((file) => file.toLowerCase().endsWith(".data"));
  return entry ? new Uint8Array(readFileSync(resolve(TEST_MAPS, entry))) : null;
}

function batch(blocks: { cell: [number, number, number]; color: [number, number, number]; itemId?: number }[]): BlockBatch {
  return {
    kind: "blocks",
    cells: Uint16Array.from(blocks.flatMap((block) => block.cell)),
    colors: Uint8Array.from(blocks.flatMap((block) => block.color)),
    itemIds: Uint16Array.from(blocks.map((block) => block.itemId ?? 1)),
    rotation: 0,
  };
}

function plates(
  tiles: { at: [number, number, number]; color: [number, number, number]; itemId?: number }[],
  scale: [number, number, number] = [1, 0.5, 0.25],
  rotation: [number, number, number] = [0, 90, 0],
): PlateBatch {
  return {
    kind: "plates",
    positions: Float32Array.from(tiles.flatMap((tile) => tile.at)),
    colors: Uint8Array.from(tiles.flatMap((tile) => tile.color)),
    itemIds: Uint16Array.from(tiles.map((tile) => tile.itemId ?? 7)),
    scale,
    rotation,
  };
}

const EMPTY: BlockBatch = { kind: "blocks", cells: new Uint16Array(0), colors: new Uint8Array(0), itemIds: new Uint16Array(0), rotation: 0 };

async function reparse(bytes: Uint8Array) {
  return parsePayload(await decryptUgcFile(bytes));
}

describe("writing a blank map", () => {
  it("produces a file this parser reads back", async () => {
    const written = await buildBlankMap(batch([{ cell: [0, 0, 0], color: [255, 255, 255] }]));
    const map = await reparse(written.bytes);
    expect(map.header.gameMode).toBe(13);
    expect(map.header.fileVersion).toBe(7);
    expect(map.mapName).toBe("UGCMap");
    expect(map.mapSize).toBe(2);
    expect(map.actors).toHaveLength(1);
    expect(map.navmesh).toEqual({ tiles: [] });
  });

  it("authenticates: the stored SHA-1 covers the padded plaintext", async () => {
    // `decryptUgcFile` throws on a mismatch, so a clean parse is the assertion;
    // this pins the envelope's own self-consistency rather than any field.
    const written = await buildBlankMap(batch([{ cell: [5, 6, 7], color: [1, 2, 3] }]));
    await expect(reparse(written.bytes)).resolves.toBeDefined();
    expect(written.bytes.length % 16).toBe(9); // 1 + 4 + 20 header, then whole blocks.
  });

  it("places blocks at the cell the planner asked for", async () => {
    const map = await reparse((await buildBlankMap(batch([
      { cell: [0, 0, 0], color: [0, 0, 0] },
      { cell: [127, 127, 127], color: [255, 255, 255] },
      { cell: [300, 4, 9], color: [10, 20, 30] },
    ]))).bytes);
    // X = b3 * 100 + b0 * 25600 + 50, Y likewise, Z without the half-cell offset.
    expect(map.actors[0].transform.location).toEqual([50, 50, 0]);
    expect(map.actors[1].transform.location).toEqual([12750, 12750, 12700]);
    // 300 = 1 * 256 + 44, so the high byte has to carry.
    expect(map.actors[2].transform.location).toEqual([44 * 100 + 25600 + 50, 450, 900]);
    expect(map.actors.every((actor) => actor.transform.mode === 1)).toBe(true);
  });

  it("stores the dye as the byte fractions the game uses", async () => {
    const map = await reparse((await buildBlankMap(batch([{ cell: [1, 1, 1], color: [111, 0, 255] }]))).bytes);
    expect(map.actors[0].params).toHaveLength(3);
    expect(map.actors[0].params[0]).toBeCloseTo(111 / 255, 6);
    expect(map.actors[0].params[1]).toBe(0);
    expect(map.actors[0].params[2]).toBe(1);
  });

  it("carries the item ID and leaves the actor unconnected", async () => {
    const map = await reparse((await buildBlankMap(batch([
      { cell: [2, 2, 2], color: [8, 8, 8], itemId: 121 },
    ]))).bytes);
    expect(map.actors[0].itemId).toBe(121);
    expect(map.actors[0].actorId).toBe(0);
  });

  /**
   * A record is the dye plus one float per entry in the item's `CustomProperty`
   * list, and the game indexes those by position without a bounds check -- so a
   * batch has to look them up per ItemID rather than write a fixed three.
   */
  it("appends each item's custom parameters after the dye", async () => {
    const map = await reparse((await buildBlankMap(
      batch([
        { cell: [0, 0, 0], color: [255, 255, 255], itemId: 1 },
        { cell: [1, 0, 0], color: [255, 0, 0], itemId: 10 },
        { cell: [2, 0, 0], color: [0, 0, 0], itemId: 134 },
      ]),
      { ...DEFAULT_BLANK_MAP, itemParams: { 10: [1], 134: [4000000, 1] } },
    )).bytes);
    expect(map.actors[0].params).toEqual([1, 1, 1]);
    expect(map.actors[1].params).toEqual([1, 0, 0, 1]);
    expect(map.actors[2].params).toEqual([0, 0, 0, 4000000, 1]);
  });

  it("writes the dye alone when no item table was supplied", async () => {
    // An absent table is the "no custom properties" answer, which is true of
    // 134 of the 150 shipped items and never produces an unloadable record.
    const map = await reparse((await buildBlankMap(batch([{ cell: [0, 0, 0], color: [1, 2, 3], itemId: 10 }]))).bytes);
    expect(map.actors[0].params).toHaveLength(3);
  });

  it("honours the requested map size", async () => {
    const written = await buildBlankMap(EMPTY, {
      gameMode: 19,
      mapSize: 0,
      mapName: "UGCMap",
      skyLevelNameIndex: 2,
      groundNameIndex: 3,
    });
    const map = await reparse(written.bytes);
    expect(map.mapSize).toBe(0);
    expect(map.header.gameMode).toBe(19);
    expect(map.actors).toHaveLength(0);
  });

  it("rejects a malformed batch instead of writing a broken file", async () => {
    await expect(buildBlankMap({ ...EMPTY, cells: new Uint16Array(3) })).rejects.toThrow(/position array/);
    await expect(buildBlankMap({ ...EMPTY, rotation: 7 })).rejects.toThrow(/rotation/);
  });
});

describe("writing scaled plates", () => {
  it("round-trips a mode 2 transform", async () => {
    const written = await buildBlankMap(plates([
      { at: [1234.5, -600, 250], color: [255, 0, 128] },
    ], [1, 0.5, 0.25], [0, 90, 0]));
    const map = await reparse(written.bytes);
    expect(map.actors).toHaveLength(1);
    const actor = map.actors[0];
    expect(actor.transform.mode).toBe(2);
    expect(actor.transform.location).toEqual([1234.5, -600, 250]);
    expect(actor.transform.scale).toEqual([1, 0.5, 0.25]);
    expect(actor.transform.rotation).toEqual([0, 90, 0]);
    expect(actor.itemId).toBe(7);
    expect(actor.params[0]).toBe(1);
    expect(actor.params[2]).toBeCloseTo(128 / 255, 6);
  });

  it("shares one scale and rotation across the batch", async () => {
    const map = await reparse((await buildBlankMap(plates([
      { at: [0, 0, 0], color: [1, 2, 3] },
      { at: [100, 0, 0], color: [4, 5, 6] },
      { at: [200, 0, 0], color: [7, 8, 9] },
    ], [1, 0.1, 0.1], [90, 0, 0]))).bytes);
    expect(map.actors).toHaveLength(3);
    for (const actor of map.actors) {
      // 0.1 is not a float32, so the stored value is the nearest one.
      expect(actor.transform.scale[0]).toBe(1);
      expect(actor.transform.scale[1]).toBeCloseTo(0.1, 6);
      expect(actor.transform.scale[2]).toBeCloseTo(0.1, 6);
      expect(actor.transform.rotation).toEqual([90, 0, 0]);
    }
    expect(map.actors.map((actor) => actor.transform.location[0])).toEqual([0, 100, 200]);
  });

  it("keeps sub-centimetre placement that the compact transform could not", async () => {
    // The whole point of mode 2: a tile centre 12.5 cm along is not on the grid.
    const map = await reparse((await buildBlankMap(plates([{ at: [12.5, 37.5, 6.25], color: [0, 0, 0] }]))).bytes);
    expect(map.actors[0].transform.location).toEqual([12.5, 37.5, 6.25]);
  });

  it("refuses a zero or non-finite scale", async () => {
    await expect(buildBlankMap(plates([{ at: [0, 0, 0], color: [0, 0, 0] }], [1, 0, 1]))).rejects.toThrow(/scale cannot be zero/);
    await expect(buildBlankMap(plates([{ at: [0, 0, 0], color: [0, 0, 0] }], [1, Number.NaN, 1]))).rejects.toThrow(/finite/);
  });

  it("refuses a non-finite position", async () => {
    await expect(buildBlankMap(plates([{ at: [0, Number.POSITIVE_INFINITY, 0], color: [0, 0, 0] }]))).rejects.toThrow(/non-finite position/);
  });

  it("writes 67 bytes per plate against 38 per block", async () => {
    // Measured over sixteen records at a time: both strides are then a whole
    // number of AES blocks, so the envelope's zero padding cannot absorb part
    // of the difference and flatter the count.
    const tile = (index: number) => ({ at: [index, 0, 0] as [number, number, number], color: [0, 0, 0] as [number, number, number] });
    const cell = (index: number) => ({ cell: [index, 0, 0] as [number, number, number], color: [0, 0, 0] as [number, number, number] });
    const grow = async (make: (count: number) => Promise<{ bytes: Uint8Array }>): Promise<number> => {
      const [small, large] = await Promise.all([make(1), make(17)]);
      return (large.bytes.length - small.bytes.length) / 16;
    };
    expect(await grow((count) => buildBlankMap(plates(Array.from({ length: count }, (_, i) => tile(i)))))).toBe(67);
    expect(await grow((count) => buildBlankMap(batch(Array.from({ length: count }, (_, i) => cell(i)))))).toBe(38);
  });
});

describe("writing per-actor scaled boxes", () => {
  function boxes(
    items: { at: [number, number, number]; scale: [number, number, number]; color: [number, number, number]; itemId?: number }[],
  ): BoxBatch {
    return {
      kind: "boxes",
      positions: Float32Array.from(items.flatMap((item) => item.at)),
      scales: Float32Array.from(items.flatMap((item) => item.scale)),
      colors: Uint8Array.from(items.flatMap((item) => item.color)),
      itemIds: Uint16Array.from(items.map((item) => item.itemId ?? 1)),
      rotation: [0, 0, 0],
    };
  }

  it("gives every actor its own scale", async () => {
    // What a merged voxel model needs and the plate batch cannot express: the
    // boxes a greedy merge produces are every size there is.
    const map = await reparse((await buildBlankMap(boxes([
      { at: [50, 50, 0], scale: [1, 1, 1], color: [255, 0, 0] },
      { at: [250, 50, 0], scale: [4, 1, 20], color: [0, 255, 0] },
      { at: [50, 50, 2000], scale: [0.25, 0.25, 0.25], color: [0, 0, 255] },
    ]))).bytes);
    expect(map.actors).toHaveLength(3);
    expect(map.actors.every((actor) => actor.transform.mode === 2)).toBe(true);
    expect(map.actors[0].transform.scale).toEqual([1, 1, 1]);
    expect(map.actors[1].transform.scale).toEqual([4, 1, 20]);
    expect(map.actors[2].transform.scale).toEqual([0.25, 0.25, 0.25]);
    expect(map.actors[1].transform.location).toEqual([250, 50, 0]);
  });

  it("refuses a zero or non-finite scale, naming the actor", async () => {
    await expect(buildBlankMap(boxes([
      { at: [0, 0, 0], scale: [1, 1, 1], color: [0, 0, 0] },
      { at: [0, 0, 0], scale: [1, 0, 1], color: [0, 0, 0] },
    ]))).rejects.toThrow(/box\[1\] scale cannot be zero/);
    await expect(buildBlankMap(boxes([{ at: [0, 0, 0], scale: [1, Number.NaN, 1], color: [0, 0, 0] }])))
      .rejects.toThrow(/box\[0\] has a non-finite scale/);
  });

  it("refuses a scale array that does not match the item count", async () => {
    const batch_ = boxes([{ at: [0, 0, 0], scale: [1, 1, 1], color: [0, 0, 0] }]);
    await expect(buildBlankMap({ ...batch_, scales: new Float32Array(6) })).rejects.toThrow(/scale array/);
  });
});

describe("writing several batches at once", () => {
  it("writes them back to back, in order", async () => {
    // How the model generator mixes record modes: compact grid records for the
    // voxels that are plain cubes, scaled ones for everything else, one file.
    const written = await buildBlankMap([
      batch([{ cell: [1, 2, 3], color: [10, 20, 30] }, { cell: [4, 5, 6], color: [40, 50, 60] }]),
      {
        kind: "boxes",
        positions: Float32Array.from([700, 800, 900]),
        scales: Float32Array.from([2, 3, 4]),
        colors: Uint8Array.from([70, 80, 90]),
        itemIds: Uint16Array.from([121]),
        rotation: [0, 0, 0],
      },
    ]);
    const map = await reparse(written.bytes);
    expect(written.actorCount).toBe(3);
    expect(map.actors.map((actor) => actor.transform.mode)).toEqual([1, 1, 2]);
    expect(map.actors[0].transform.location).toEqual([150, 250, 300]);
    expect(map.actors[2].transform.location).toEqual([700, 800, 900]);
    expect(map.actors[2].transform.scale).toEqual([2, 3, 4]);
    expect(map.actors[2].itemId).toBe(121);
  });

  it("treats a lone batch and a list of one identically", async () => {
    const one = await buildBlankMap(batch([{ cell: [7, 8, 9], color: [1, 2, 3] }]));
    const list = await buildBlankMap([batch([{ cell: [7, 8, 9], color: [1, 2, 3] }])]);
    expect(list.bytes).toEqual(one.bytes);
  });

  it("writes nothing for an empty list", async () => {
    const written = await buildBlankMap([]);
    expect(written.actorCount).toBe(0);
    expect((await reparse(written.bytes)).actors).toHaveLength(0);
  });
});

describe("appending to an existing map", () => {
  const source = sampleMap();
  const withSample = source ? it : it.skip;

  withSample("reproduces the file byte for byte when nothing is added", async () => {
    const written = await appendBlocks(source as Uint8Array, EMPTY);
    // Everything the parser walks past -- the relationship maps, the half-megabyte
    // Detour blob -- is spliced rather than rebuilt, so a no-op append is a
    // no-op on the bytes. This is the check that the splice offsets are right.
    expect(written.bytes).toEqual(source);
  });

  withSample("adds the blocks and keeps everything else", async () => {
    const before = await reparse(source as Uint8Array);
    const written = await appendBlocks(source as Uint8Array, batch([
      { cell: [10, 11, 12], color: [200, 100, 50], itemId: 121 },
      { cell: [10, 11, 13], color: [0, 0, 0], itemId: 121 },
    ]));
    const after = await reparse(written.bytes);

    expect(written.sourceActorCount).toBe(before.actors.length);
    expect(after.actors).toHaveLength(before.actors.length + 2);
    expect(after.mapName).toBe(before.mapName);
    expect(after.mapSize).toBe(before.mapSize);
    expect(after.header.gameMode).toBe(before.header.gameMode);
    expect(after.navmesh?.tiles.length).toBe(before.navmesh?.tiles.length);

    // The original actors are untouched, and the new ones are last.
    expect(after.actors[0]).toEqual(before.actors[0]);
    const appended = after.actors[before.actors.length];
    expect(appended.itemId).toBe(121);
    expect(appended.transform.location).toEqual([1050, 1150, 1200]);
    expect(appended.params[0]).toBeCloseTo(200 / 255, 6);
  });

  withSample("leaves the source bytes alone", async () => {
    const copy = (source as Uint8Array).slice();
    await appendBlocks(source as Uint8Array, batch([{ cell: [1, 2, 3], color: [4, 5, 6] }]));
    expect(source).toEqual(copy);
  });

  it("refuses a file it cannot read", async () => {
    await expect(appendBlocks(new Uint8Array(64), EMPTY)).rejects.toThrow();
  });
});
