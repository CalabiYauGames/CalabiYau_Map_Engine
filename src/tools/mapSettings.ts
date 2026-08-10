/**
 * The five fields the game's 地图设置 dialog edits, and the game's own tables
 * behind them.
 *
 * Four of them are bytes in the file: `mapSize` in the payload prefix, the game
 * mode in the outer header, and the sky/ground indices just past the actor
 * array.  The fifth, the map name, is not: real files store the constant
 * "UGCMap" in the payload and carry the player-visible name in the *file name*
 * (`{gameMode}_{timestamp}_{name}.data`, which `UGCFileProxy:GetShowNameByName`
 * splits back apart).  So the name here names the file, and the payload keeps
 * the constant the game writes.
 *
 * Every option list below is the game's, in the game's order:
 *
 * - sizes: `MapSizeArray` in `paks/PM/Plugins/UGC/Config/DefaultUGC.ini`
 * - modes, ground and sky: the `Switch_*` item lists in
 *   `WBP_UGCRoomSetting`, with labels from `ST_Common` / `ST_UIUGC` and the
 *   mode bytes resolved through `PlayModeProxy`'s play-mode-to-game-mode table
 *   into `EPMGameModeType`.
 */

import { MAP_SIZE_CELLS, mapSizeLabel } from "./imageMap/paintBlocks";

export interface MapSettings {
  /** Player-visible name; carried by the file name, not by the payload. */
  mapName: string;
  /** `EUGCMapSizeByTile`-ish index into `MAP_SIZE_CELLS`. */
  mapSize: number;
  /** `EPMGameModeType`, the byte the game also prefixes to the file name. */
  gameMode: number;
  groundNameIndex: number;
  skyLevelNameIndex: number;
}

export interface MapSettingChoice {
  value: number;
  label: string;
}

/**
 * The modes the create dialog offers, as `EPMGameModeType` bytes.
 *
 * The widget lists play modes; the byte written to the file is what
 * `PlayModeProxy:GetGameModeByPlayMode` maps them to, which is not the same
 * number -- 无限团竞 is play mode 1 but game mode 13, and 13 is what the sample
 * map's header and file name both carry.
 */
export const GAME_MODE_OPTIONS: MapSettingChoice[] = [
  { value: 2, label: "爆破入侵" },
  { value: 13, label: "无限团竞" },
  { value: 15, label: "晶源感染" },
  { value: 27, label: "极限刀战" },
  { value: 36, label: "晶源追击" },
  { value: 23, label: "炸弹派对" },
  { value: 39, label: "团队跑酷" },
];

/** `Switch_FloorType`, index = `groundNameIndex`. */
export const GROUND_OPTIONS: MapSettingChoice[] = [
  { value: 0, label: "草地" },
  { value: 1, label: "水面" },
  { value: 2, label: "水泥" },
  { value: 3, label: "土壤" },
];

/** `Switch_SkyBoxType`, index = `skyLevelNameIndex`; one `UGCMap_SkyRender_N` each. */
export const SKY_OPTIONS: MapSettingChoice[] = [
  { value: 0, label: "晴天" },
  { value: 1, label: "黄昏" },
  { value: 2, label: "乌云" },
];

export const MAP_SIZE_OPTIONS: MapSettingChoice[] = Object.keys(MAP_SIZE_CELLS)
  .map(Number)
  .sort((a, b) => a - b)
  .map((value) => ({ value, label: mapSizeLabel(value) }));

/** What the game itself stores in the payload's name field, in every file seen. */
export const PAYLOAD_MAP_NAME = "UGCMap";

export const MAP_NAME_MIN_LENGTH = 2;
export const MAP_NAME_MAX_LENGTH = 20;

/**
 * Where a fresh install starts.
 *
 * The mode, sky and ground are the sample map's, and the size is the large one
 * the picture generator was already defaulting to -- a generator's canvas is
 * bounded by the map it is drawn on, so starting at 64 x 64 would silently
 * shrink every picture made before the panel existed.
 */
export const DEFAULT_MAP_SETTINGS: MapSettings = {
  mapName: "我的地图",
  mapSize: 2,
  gameMode: 13,
  groundNameIndex: 0,
  skyLevelNameIndex: 1,
};

function labelOf(options: MapSettingChoice[], value: number, unknown: string): string {
  return options.find((option) => option.value === value)?.label ?? `${unknown} ${value}`;
}

export function gameModeLabel(value: number): string {
  return labelOf(GAME_MODE_OPTIONS, value, "模式");
}

export function groundLabel(value: number): string {
  return labelOf(GROUND_OPTIONS, value, "地板");
}

export function skyLabel(value: number): string {
  return labelOf(SKY_OPTIONS, value, "天空");
}

/**
 * The game's own rule for an acceptable map name, from `UGCRoomSettingPanel`.
 *
 * Its pattern rejects any ASCII character that is not a letter, a digit, a
 * space, an apostrophe or a parenthesis, and lets every non-ASCII character
 * through by matching UTF-8 lead and continuation bytes. Underscore is
 * therefore banned, and that is not incidental: the file name joins the mode,
 * the timestamp and the name with underscores, and the game reads the name back
 * by splitting on them.
 *
 * Length is counted the way `UKismetStringLibrary.Len` counts it, in UTF-16
 * units, so an astral character costs two.
 */
export function mapNameError(name: string): string | null {
  if (name.length < MAP_NAME_MIN_LENGTH || name.length > MAP_NAME_MAX_LENGTH) {
    return `地图名需要 ${MAP_NAME_MIN_LENGTH} - ${MAP_NAME_MAX_LENGTH} 个字符`;
  }
  const illegal = [...name].find((char) => char.codePointAt(0)! < 0x80 && !/[A-Za-z0-9 '()]/.test(char));
  if (illegal !== undefined) {
    const shown = illegal === " " ? "空格" : illegal.codePointAt(0)! < 0x20 ? `\\x${illegal.codePointAt(0)!.toString(16)}` : illegal;
    return `地图名不能包含「${shown}」，游戏只接受字母、数字、括号与中文等非 ASCII 字符`;
  }
  return null;
}

/** `2026.08.07-21.10.47`, local time, as the game stamps its saves. */
export function fileTimestamp(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const date = [at.getFullYear(), pad(at.getMonth() + 1), pad(at.getDate())].join(".");
  const time = [pad(at.getHours()), pad(at.getMinutes()), pad(at.getSeconds())].join(".");
  return `${date}-${time}`;
}

/**
 * The name to save under, in the game's convention.
 *
 * Following it is what makes the map show up under its own name in 草稿箱: the
 * game lists local files by splitting the stem on underscores and taking the
 * third field.
 */
export function mapFileName(settings: MapSettings, at: Date): string {
  return `${settings.gameMode}_${fileTimestamp(at)}_${settings.mapName}.data`;
}

/**
 * The name the game would show for a file, given its name.
 *
 * A port of `UGCFileProxy:GetShowNameByName`: three or more underscore-separated
 * fields means the third one is the name, and anything else is shown whole.
 */
export function showNameOf(fileName: string): string {
  const stem = fileName.replace(/\.data$/i, "");
  const fields = stem.split("_");
  return fields.length > 2 ? fields[2] : stem;
}

/** One line of the settings, for a panel that has no room for five. */
export function settingsSummary(settings: MapSettings): string {
  return [gameModeLabel(settings.gameMode), mapSizeLabel(settings.mapSize), groundLabel(settings.groundNameIndex), skyLabel(settings.skyLevelNameIndex)].join(" · ");
}

function integerOr(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

/**
 * Read settings back from persisted storage.
 *
 * Out-of-range values fall back rather than throw, and an index the shipped
 * tables do not name is still kept if the file format can hold it: the game has
 * grown a map size the dumped enum never named once already, and a stored 4
 * should survive this app not knowing what to call it.
 */
export function sanitizeMapSettings(value: unknown): MapSettings {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Partial<Record<keyof MapSettings, unknown>>;
  const mapName = typeof raw.mapName === "string" && raw.mapName.length ? raw.mapName.slice(0, MAP_NAME_MAX_LENGTH) : DEFAULT_MAP_SETTINGS.mapName;
  return {
    mapName,
    mapSize: integerOr(raw.mapSize, DEFAULT_MAP_SETTINGS.mapSize, 0, 0xff),
    gameMode: integerOr(raw.gameMode, DEFAULT_MAP_SETTINGS.gameMode, 0, 0xff),
    groundNameIndex: integerOr(raw.groundNameIndex, DEFAULT_MAP_SETTINGS.groundNameIndex, 0, 0x7fffffff),
    skyLevelNameIndex: integerOr(raw.skyLevelNameIndex, DEFAULT_MAP_SETTINGS.skyLevelNameIndex, 0, 0x7fffffff),
  };
}
