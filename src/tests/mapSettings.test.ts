// The default jsdom environment, not the writer tests' node one: this file also
// drives the persisted store, which wants a `localStorage` to write through.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { BlockBatch } from "../data/compileInWorker";
import { useMapSettingsStore } from "../state/mapSettingsStore";
import { MAP_SIZE_CELLS } from "../tools/imageMap/paintBlocks";
import {
  copyMapName,
  fileTimestamp,
  gameModeLabel,
  groundLabel,
  headerPatchFor,
  mapFileName,
  mapNameError,
  mapSettingsEqual,
  sanitizeMapSettings,
  showNameOf,
  skyLabel,
  DEFAULT_MAP_SETTINGS,
  GAME_MODE_OPTIONS,
  GROUND_OPTIONS,
  MAP_SIZE_OPTIONS,
  SKY_OPTIONS,
  type MapSettings,
} from "../tools/mapSettings";
import { loadWasmPack, type WasmPack } from "./wasmPackHarness";

const EMPTY: BlockBatch = { kind: "blocks", cells: new Uint16Array(0), colors: new Float32Array(0), itemIds: new Uint16Array(0), rotation: 0 };

const PACK = resolve(dirname(fileURLToPath(import.meta.url)), "../generated/ugc.pack");
const TEST_MAPS = resolve(dirname(fileURLToPath(import.meta.url)), "../../../Test_Maps");
let pack: WasmPack;

beforeAll(async () => {
  pack = await loadWasmPack(PACK);
});

/** The real sample map, when this checkout has one. */
function sampleMap(): Uint8Array | null {
  if (!existsSync(TEST_MAPS)) return null;
  const entry = readdirSync(TEST_MAPS).find((file) => file.toLowerCase().endsWith(".data"));
  return entry ? new Uint8Array(readFileSync(resolve(TEST_MAPS, entry))) : null;
}

function block(cell: [number, number, number]): BlockBatch {
  return {
    kind: "blocks",
    cells: Uint16Array.from(cell),
    colors: Float32Array.from([0.125, 1.25, -2.5]),
    itemIds: Uint16Array.from([1]),
    rotation: 0,
  };
}

describe("the game's option tables", () => {
  it("uses EPMGameModeType bytes, not play-mode ids", () => {
    // 爆破入侵 is play mode 2 and game mode 2, but 无限团竞 is play mode 1 and
    // game mode 13 -- and 13 is what the sample map's header carries. Getting
    // this wrong writes a file the game files under the wrong mode.
    expect(GAME_MODE_OPTIONS[0]).toEqual({ value: 2, label: "爆破入侵" });
    expect(GAME_MODE_OPTIONS.find((option) => option.label === "无限团竞")?.value).toBe(13);
    expect(GAME_MODE_OPTIONS.map((option) => option.value)).toEqual([2, 13, 15, 27, 36, 23, 39, 21]);
    expect(gameModeLabel(21)).toBe("推塔射击");
    expect(new Set(GAME_MODE_OPTIONS.map((option) => option.value)).size).toBe(GAME_MODE_OPTIONS.length);
  });

  it("indexes ground and sky presets from zero, in the widget's order", () => {
    expect(GROUND_OPTIONS.map((option) => option.value)).toEqual([0, 1, 2, 3]);
    expect(GROUND_OPTIONS[0].label).toBe("草地");
    // One sub-level each: UGCMap_SkyRender_0..2.
    expect(SKY_OPTIONS.map((option) => option.value)).toEqual([0, 1, 2]);
    expect(SKY_OPTIONS[0].label).toBe("晴天");
  });

  it("offers every map size the config file declares", () => {
    expect(MAP_SIZE_OPTIONS.map((option) => option.value)).toEqual(Object.keys(MAP_SIZE_CELLS).map(Number));
  });

  it("names a value it does not know rather than dropping it", () => {
    expect(gameModeLabel(19)).toBe("模式 19");
    expect(groundLabel(9)).toBe("地板 9");
    expect(skyLabel(9)).toBe("天空 9");
  });
});

describe("map name validation", () => {
  it("accepts what the game accepts", () => {
    expect(mapNameError("我的地图")).toBeNull();
    expect(mapNameError("Arena 2")).toBeNull();
    expect(mapNameError("伊薇特的救赎（单人解密闯关）V3")).toBeNull();
    expect(mapNameError("(A)")).toBeNull();
  });

  it("holds the game's 2 - 20 character limit", () => {
    expect(mapNameError("")).toMatch(/2 - 20/);
    expect(mapNameError("a")).toMatch(/2 - 20/);
    expect(mapNameError("a".repeat(20))).toBeNull();
    expect(mapNameError("a".repeat(21))).toMatch(/2 - 20/);
  });

  it("rejects the underscore the file name is split on", () => {
    // Not a stylistic rule: the game reads the map name back out of
    // `mode_time_name.data` by splitting on underscores.
    expect(mapNameError("my_map")).toMatch(/「_」/);
  });

  it("rejects other ASCII punctuation, which also keeps the file name legal", () => {
    for (const name of ["a/b", "a:b", "a.b", "a*b", 'a"b', "a?b"]) {
      expect(mapNameError(name), name).not.toBeNull();
    }
  });
});

describe("the game's file naming", () => {
  const at = new Date(2026, 7, 7, 21, 10, 47);

  it("stamps the time the way the game does", () => {
    expect(fileTimestamp(at)).toBe("2026.08.07-21.10.47");
  });

  it("writes mode, time and name, joined by underscores", () => {
    const settings: MapSettings = { ...DEFAULT_MAP_SETTINGS, gameMode: 13, mapName: "伊薇特的救赎（单人解密闯关）V3" };
    expect(mapFileName(settings, at)).toBe("13_2026.08.07-21.10.47_伊薇特的救赎（单人解密闯关）V3.data");
  });

  it("round-trips through the game's own show-name rule", () => {
    const settings: MapSettings = { ...DEFAULT_MAP_SETTINGS, mapName: "我的地图" };
    expect(showNameOf(mapFileName(settings, at))).toBe(settings.mapName);
  });

  it("shows a name that follows no convention whole", () => {
    expect(showNameOf("picture.data")).toBe("picture");
    expect(showNameOf("13_only-two-fields")).toBe("13_only-two-fields");
  });

  it("names a copy the way the game names one", () => {
    expect(copyMapName("我的地图", [])).toBe("我的地图(1)");
    // The counter is shared across every map, not kept per name: `GetNewMapName`
    // takes the largest number it can find anywhere in the local list.
    expect(copyMapName("我的地图", ["夜战(7)", "晴天关"])).toBe("我的地图(8)");
  });

  it("cuts a copy back to its base rather than stacking suffixes", () => {
    expect(copyMapName("我的地图(1)", ["我的地图(1)"])).toBe("我的地图(2)");
    expect(copyMapName("我的地图(2)", [])).toBe("我的地图(3)");
    // A group that holds no number still marks where the base ends, as in the
    // game; and a name with no group at all is used whole.
    expect(copyMapName("我的地图(草稿)", [])).toBe("我的地图(1)");
    expect(copyMapName("Yvette's map", [])).toBe("Yvette's map(1)");
  });

  it("keeps a copy name legal for the game and for its own show-name rule", () => {
    const name = copyMapName("我的地图", ["我的地图"]);
    expect(mapNameError(name)).toBeNull();
    expect(showNameOf(mapFileName({ ...DEFAULT_MAP_SETTINGS, mapName: name }, at))).toBe(name);
  });
});

describe("persisted settings", () => {
  beforeEach(() => useMapSettingsStore.getState().reset());

  it("falls back to defaults for anything that is not a settings object", () => {
    expect(sanitizeMapSettings(null)).toEqual(DEFAULT_MAP_SETTINGS);
    expect(sanitizeMapSettings("13")).toEqual(DEFAULT_MAP_SETTINGS);
    expect(sanitizeMapSettings({ mapSize: "large", gameMode: 1.5 })).toEqual(DEFAULT_MAP_SETTINGS);
  });

  it("keeps an index this app has no name for", () => {
    // The game has already shipped a map size the dumped enum never named; a
    // stored value the tables do not cover is data, not corruption.
    expect(sanitizeMapSettings({ ...DEFAULT_MAP_SETTINGS, mapSize: 4, gameMode: 19 })).toMatchObject({ mapSize: 4, gameMode: 19 });
  });

  it("lets the name be half-typed while it is being typed", () => {
    useMapSettingsStore.getState().patch({ mapName: "" });
    expect(useMapSettingsStore.getState().settings.mapName).toBe("");
    expect(mapNameError(useMapSettingsStore.getState().settings.mapName)).not.toBeNull();
  });

  it("goes back to the defaults it started from", () => {
    useMapSettingsStore.getState().patch({ mapName: "别的名字", mapSize: 0, gameMode: 27 });
    useMapSettingsStore.getState().reset();
    expect(useMapSettingsStore.getState().settings).toEqual(DEFAULT_MAP_SETTINGS);
  });
});

describe("staging settings against an open map", () => {
  const OPEN: MapSettings = { mapName: "沙漠小镇", mapSize: 2, gameMode: 13, groundNameIndex: 0, skyLevelNameIndex: 1 };

  it("stages only what differs from the file", () => {
    expect(headerPatchFor(OPEN, OPEN)).toEqual({});
    expect(headerPatchFor({ ...OPEN, skyLevelNameIndex: 2 }, OPEN)).toEqual({ skyLevelNameIndex: 2 });
    expect(headerPatchFor({ ...OPEN, mapSize: 3, gameMode: 27 }, OPEN)).toEqual({ mapSize: 3, gameMode: 27 });
  });

  it("never stages the name, which lives in the file name", () => {
    // Writing it would put it in the payload, where every file the game writes
    // keeps the constant "UGCMap" instead.
    expect(headerPatchFor({ ...OPEN, mapName: "新名字" }, OPEN)).toEqual({});
  });

  it("counts a value put back as nothing staged", () => {
    const changed = { ...OPEN, groundNameIndex: 3 };
    expect(headerPatchFor(changed, OPEN)).toEqual({ groundNameIndex: 3 });
    expect(headerPatchFor({ ...changed, groundNameIndex: OPEN.groundNameIndex }, OPEN)).toEqual({});
  });

  it("compares whole sets, name included", () => {
    expect(mapSettingsEqual(OPEN, { ...OPEN })).toBe(true);
    expect(mapSettingsEqual(OPEN, { ...OPEN, mapName: "别的" })).toBe(false);
    expect(mapSettingsEqual(OPEN, { ...OPEN, skyLevelNameIndex: 0 })).toBe(false);
  });
});

describe("applying settings to an existing map", () => {
  function navBytes(value: ArrayBuffer | null): Uint8Array {
    return value ? new Uint8Array(value) : new Uint8Array();
  }

  it("rewrites all four stored fields and leaves the actors alone", () => {
    const source = pack.build({
      target: "blank",
      batch: block([3, 4, 5]),
      options: {
        gameMode: 13,
        mapSize: 2,
        mapName: "UGCMap",
        skyLevelNameIndex: 1,
        groundNameIndex: 0,
      },
    });
    const before = pack.compile(source.bytes, "fixture");

    const written = pack.build({
      target: "edit",
      sourceBytes: source.bytes,
      plan: { header: { gameMode: 2, mapSize: 0, skyLevelNameIndex: 2, groundNameIndex: 3 } },
    });
    const after = pack.compile(written.bytes, "fixture");

    expect(after.loadedScene.manifest.gameMode).toBe(2);
    expect(after.loadedScene.manifest.mapSize).toBe(0);
    expect(after.loadedScene.manifest.skyLevelNameIndex).toBe(2);
    expect(after.loadedScene.manifest.groundNameIndex).toBe(3);
    // The whole point of the header patch: nothing about the map's contents moves.
    expect(new Uint8Array(after.loadedScene.actors)).toEqual(new Uint8Array(before.loadedScene.actors));
    expect(after.loadedScene.manifest.mapName).toBe(before.loadedScene.manifest.mapName);
    expect(navBytes(after.loadedScene.navmesh)).toEqual(navBytes(before.loadedScene.navmesh));
  });

  it("writes 推塔射击 to an existing map as game mode 21", () => {
    const source = pack.build({
      target: "blank",
      batch: EMPTY,
      options: {
        gameMode: 13,
        mapSize: 2,
        mapName: "UGCMap",
        skyLevelNameIndex: 1,
        groundNameIndex: 0,
      },
    });
    const written = pack.build({
      target: "edit",
      sourceBytes: source.bytes,
      plan: { header: { gameMode: 21 } },
    });

    expect(pack.compile(written.bytes, "fixture").loadedScene.manifest.gameMode).toBe(21);
  });

  it("reads back the indices a fresh map was written with", () => {
    const written = pack.build({
      target: "blank",
      batch: EMPTY,
      options: {
        gameMode: 39,
        mapSize: 3,
        mapName: "UGCMap",
        skyLevelNameIndex: 2,
        groundNameIndex: 1,
      },
    });
    const map = pack.compile(written.bytes, "fixture");
    expect(map.loadedScene.manifest.gameMode).toBe(39);
    expect(map.loadedScene.manifest.mapSize).toBe(3);
    expect(map.loadedScene.manifest.skyLevelNameIndex).toBe(2);
    expect(map.loadedScene.manifest.groundNameIndex).toBe(1);
  });

  it("reads 推塔射击 back from a fresh map", () => {
    const written = pack.build({
      target: "blank",
      batch: EMPTY,
      options: {
        gameMode: 21,
        mapSize: 3,
        mapName: "UGCMap",
        skyLevelNameIndex: 2,
        groundNameIndex: 1,
      },
    });

    expect(pack.compile(written.bytes, "fixture").loadedScene.manifest.gameMode).toBe(21);
  });

  /**
   * The same edit on a real map, not a two-actor toy.
   *
   * A settings change is the one edit a user makes to a map they care about, so
   * what matters is the negative: 89,557 actor records and half a megabyte of
   * navigation data come out the far side untouched, byte for byte.
   */
  it("leaves a real map's actors and navmesh byte-identical", () => {
    const source = sampleMap();
    if (!source) return;
    const before = pack.compile(source, "sample");

    const written = pack.build({
      target: "edit",
      sourceBytes: source,
      plan: { header: { gameMode: 2, mapSize: 1, skyLevelNameIndex: 0, groundNameIndex: 2 } },
    });
    const after = pack.compile(written.bytes, "sample");

    expect(after.loadedScene.manifest.gameMode).toBe(2);
    expect(after.loadedScene.manifest.mapSize).toBe(1);
    expect(after.loadedScene.manifest.skyLevelNameIndex).toBe(0);
    expect(after.loadedScene.manifest.groundNameIndex).toBe(2);
    expect(new Uint8Array(after.loadedScene.actors)).toEqual(new Uint8Array(before.loadedScene.actors));
    expect(navBytes(after.loadedScene.navmesh)).toEqual(navBytes(before.loadedScene.navmesh));
  });
});
