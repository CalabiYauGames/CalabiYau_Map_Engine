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

// 中文：地图设置字段与游戏自带枚举表——尺寸、模式、地面与天空。

import { MAP_SIZE_CELLS, mapSizeLabel } from "./imageMap/paintBlocks";
import type { MapHeaderPatch } from "../data/compileInWorker";

// 中文：一份地图设置：名称、尺寸索引、游戏模式与地面/天空索引。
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
// 中文：游戏模式选项，值为写入文件的 EPMGameModeType 字节。
export const GAME_MODE_OPTIONS: MapSettingChoice[] = [
  { value: 2, label: "爆破入侵" },
  { value: 13, label: "无限团竞" },
  { value: 15, label: "晶源感染" },
  { value: 27, label: "极限刀战" },
  { value: 36, label: "晶源追击" },
  { value: 23, label: "炸弹派对" },
  { value: 39, label: "团队跑酷" },
  { value: 21, label: "推塔射击" },
];

/** `Switch_FloorType`, index = `groundNameIndex`. */
// 中文：地面类型选项，索引对应 Switch_FloorType。
export const GROUND_OPTIONS: MapSettingChoice[] = [
  { value: 0, label: "草地" },
  { value: 1, label: "水面" },
  { value: 2, label: "水泥" },
  { value: 3, label: "土壤" },
];

/** `Switch_SkyBoxType`, index = `skyLevelNameIndex`; one `UGCMap_SkyRender_N` each. */
// 中文：天空盒选项，索引对应 Switch_SkyBoxType。
export const SKY_OPTIONS: MapSettingChoice[] = [
  { value: 0, label: "晴天" },
  { value: 1, label: "黄昏" },
  { value: 2, label: "乌云" },
];

// 中文：地图尺寸选项，来自 MAP_SIZE_CELLS 并按键值排序。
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

/**
 * Whether the viewport draws the world this map lives in.
 *
 * Deliberately not part of `MapSettings`: those five fields are what a map file
 * carries, and this is a fact about this window. Mixing them would put a view
 * preference into `sanitizeMapSettings`, and from there one step away from
 * being written into somebody's `.data`.
 *
 * One switch rather than the two it used to be. The game does not offer a map
 * with a sky and no ground, or the reverse -- both indices are always set and
 * both levels are always streamed in -- and once the sky's own sun, fog and
 * post-process drive the whole frame, half a world is not a view of anything
 * the game shows.
 */
// 中文：环境预览开关：是否在视口中绘制天空与地面。
export interface EnvironmentPreview {
  world: boolean;
}

export const DEFAULT_ENVIRONMENT_PREVIEW: EnvironmentPreview = { world: true };

// 中文：兼容旧版 sky/ground 两个开关，统一迁移为 world。
export function sanitizeEnvironmentPreview(value: unknown): EnvironmentPreview {
  const raw = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (typeof raw.world === "boolean") return { world: raw.world };
  // A store written before the two switches were merged. Either of them being
  // up meant the previous session wanted to see the world, so that is what it
  // is carried across as.
  if (typeof raw.sky === "boolean" || typeof raw.ground === "boolean") {
    return { world: raw.sky === true || raw.ground === true };
  }
  return { ...DEFAULT_ENVIRONMENT_PREVIEW };
}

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
// 中文：按游戏规则校验地图名；返回错误文案，合法时返回 null。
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
// 中文：按游戏的保存命名习惯格式化时间戳。
export function fileTimestamp(at: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  const date = [at.getFullYear(), pad(at.getMonth() + 1), pad(at.getDate())].join(".");
  const time = [pad(at.getHours()), pad(at.getMinutes()), pad(at.getSeconds())].join(".");
  return `${date}-${time}`;
}

/**
 * The name to save under, in the game's convention.
 *
 * `{gameMode}_{timestamp}_{name}.data`, built the same way in all four places
 * the game names a file: saving or renaming a map (`UGCSavedFileListMediator`'s
 * `UpdateFileDetail`), copying one (`UGCCopyMap`), importing a local one
 * (`OnClickImportMap`) and downloading a published one
 * (`UGCFileProxy:DownloadFileRequest`). Every one of them stamps the time of
 * the *save* rather than of the map's creation -- the game writes a new path and
 * moves the old file onto it -- which is why this takes `at` instead of reusing
 * whatever timestamp the file being written already carried.
 *
 * Following the rule is what makes the map show up in 草稿箱 under its own name
 * and in the right mode: the game splits the stem on underscores and reads
 * field three as the name (`UGCFileProxy:GetShowNameByName`) and field one as
 * the game mode (`FileListItem:UpdateInfoByName`, which is where the `?EditMode=`
 * it launches the editor with comes from).
 */
// 中文：按「模式_时间戳_名称.data」规则生成存档文件名。
export function mapFileName(settings: MapSettings, at: Date): string {
  return `${settings.gameMode}_${fileTimestamp(at)}_${settings.mapName}.data`;
}

/**
 * The name the game would show for a file, given its name.
 *
 * A port of `UGCFileProxy:GetShowNameByName`: three or more underscore-separated
 * fields means the third one is the name, and anything else is shown whole.
 */
// 中文：从文件名反解玩家可见的地图名（第三段）。
export function showNameOf(fileName: string): string {
  const stem = fileName.replace(/\.data$/i, "");
  const fields = stem.split("_");
  return fields.length > 2 ? fields[2] : stem;
}

/** The last `(…)` group in a name, and what it holds, or null when there is none. */
function trailingGroup(name: string): { at: number; value: number | null } | null {
  const close = name.lastIndexOf(")");
  const open = name.lastIndexOf("(");
  if (open < 0 || close < open) return null;
  const inner = name.slice(open + 1, close);
  return { at: open, value: /^\s*\d+\s*$/.test(inner) ? Number(inner) : null };
}

/**
 * The name the game gives a copy, from `UGCSavedFileListMediator:GetNewMapName`.
 *
 * `名字(N+1)`, where N is the largest number in a `(…)` group across the name
 * being copied *and every other local map* -- one shared counter rather than one
 * per name, so copying 晴天关 while 夜战(7) sits in the same folder gives
 * 晴天关(8). A name that already ends in a group is cut back to its base first,
 * which is what keeps a copy of a copy from growing 名字(1)(2). The game cuts at
 * the bracket whether or not what follows parses as a number, and so does this.
 *
 * `localNames` is the show names of the maps to count against -- the game reads
 * `GetLocalFileList`, the whole of 草稿箱; this app can only offer the maps it
 * has been pointed at, so a collision with a file it has never seen is still
 * possible and the save picker is what catches it.
 *
 * Deliberately not ported: the game measures the group on the whitespace-
 * stripped string and then cuts the *original* at that offset, so its own copy
 * of `my map (2)` is `my ma(3)`. Nothing reads a base name back out of a file
 * name -- 草稿箱 splits on underscores and shows field three -- so the slip is
 * invisible from the outside, and this returns `my map (3)`.
 */
// 中文：复制地图时生成「名字(N+1)」，N 取本地所有地图的最大编号。
export function copyMapName(originalName: string, localNames: Iterable<string>): string {
  const own = trailingGroup(originalName);
  const base = own ? originalName.slice(0, own.at) : originalName;
  let highest = own?.value ?? 0;
  for (const name of localNames) {
    const group = trailingGroup(name);
    if (group && group.value !== null) highest = Math.max(highest, group.value);
  }
  return `${base}(${highest + 1})`;
}

/** One line of the settings, for a panel that has no room for five. */
// 中文：设置摘要单行文本，供空间受限的面板展示。
export function settingsSummary(settings: MapSettings): string {
  return [gameModeLabel(settings.gameMode), mapSizeLabel(settings.mapSize), groundLabel(settings.groundNameIndex), skyLabel(settings.skyLevelNameIndex)].join(" · ");
}

/** Whether two sets would produce the same file, name included. */
export function mapSettingsEqual(a: MapSettings, b: MapSettings): boolean {
  return a.mapName === b.mapName
    && a.mapSize === b.mapSize
    && a.gameMode === b.gameMode
    && a.groundNameIndex === b.groundNameIndex
    && a.skyLevelNameIndex === b.skyLevelNameIndex;
}

/**
 * What an open map's header would have to become to match `next`.
 *
 * Only the fields that actually differ, so that a value changed and put back
 * stages nothing at all -- see `EditorModel.setHeader`, which takes this as the
 * whole staged patch rather than merging it.
 *
 * The name is never in it. It is not in the payload: real files keep the
 * constant "UGCMap" there and carry the player-visible name in the file name,
 * so renaming an existing map is a thing you do to a file, not an edit that can
 * be written into one.
 */
// 中文：计算已打开地图头字段需要的最小改动（不含名称）。
export function headerPatchFor(next: MapSettings, original: MapSettings): MapHeaderPatch {
  const patch: MapHeaderPatch = {};
  if (next.mapSize !== original.mapSize) patch.mapSize = next.mapSize;
  if (next.gameMode !== original.gameMode) patch.gameMode = next.gameMode;
  if (next.groundNameIndex !== original.groundNameIndex) patch.groundNameIndex = next.groundNameIndex;
  if (next.skyLevelNameIndex !== original.skyLevelNameIndex) patch.skyLevelNameIndex = next.skyLevelNameIndex;
  return patch;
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
// 中文：读取持久化设置：越界值回退默认，未知但可存的索引保留。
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
