/**
 * What a file or folder in a map root may be called.
 *
 * The rules are Windows', not the browser's. `getFileHandle(name, {create})`
 * will take names the shell then cannot show, and the roots this app mounts are
 * ordinary game directories on a Windows disk; Chrome rejects the worst of them
 * itself, but with a `TypeError` that names nothing a user could act on. So the
 * check lives here, where the message can point at the offending character.
 *
 * Authoring files keep their typed extension through every operation. The tree
 * only lists recognised extensions, so a rename that dropped one would look
 * exactly like a delete -- the file would simply stop being there.
 */

// 中文：地图根目录内文件名/文件夹名的校验、扩展名与自动命名规则。

export const MAP_EXTENSION = ".data";
export const PROJECT_EXTENSION = ".cugc";
export const PREFAB_PACKAGE_EXTENSION = ".ugcp";

// 中文：编辑器能识别的三种授权文件：地图、工程、预制体包。
export type AuthoringFileKind = "data" | "project" | "prefab-package";

const EXTENSION_BY_FILE_KIND: Readonly<Record<AuthoringFileKind, string>> = Object.freeze({
  data: MAP_EXTENSION,
  project: PROJECT_EXTENSION,
  "prefab-package": PREFAB_PACKAGE_EXTENSION,
});

/**
 * The most a name may run to.
 *
 * Not a filesystem limit -- NTFS allows 255 -- but a path one: these names sit
 * inside a directory the user picked, and a 255-character leaf a few folders
 * down is how a tree ends up unusable by every other tool on the machine.
 */
export const ENTRY_NAME_MAX_LENGTH = 120;

const ILLEGAL_CHARACTERS = /[\\/:*?"<>|]/;
/** `CON`, `LPT1` and friends, which Windows reserves whatever extension follows. */
const RESERVED_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** Tested by codepoint rather than by pattern, so the source holds no control bytes. */
function isControlCharacter(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return code < 0x20 || code === 0x7f;
}

function shownCharacter(character: string): string {
  if (character === " ") return "空格";
  const code = character.codePointAt(0) ?? 0;
  return isControlCharacter(character) ? `\\x${code.toString(16).padStart(2, "0")}` : character;
}

export type EntryKind = "file" | "directory";

/**
 * Why this name cannot be used, or null when it can.
 *
 * Takes the name as typed after trimming; a name that is only whitespace is
 * empty rather than a name made of spaces, which is a thing Windows will not
 * store anyway.
 */
// 中文：按 Windows 文件系统规则校验名称，返回可读错误或 null。
export function entryNameError(
  name: string,
  kind: EntryKind,
  fileKind: AuthoringFileKind = "data",
): string | null {
  if (!name) return "名称不能为空";
  if (name.length > ENTRY_NAME_MAX_LENGTH) return `名称不能超过 ${ENTRY_NAME_MAX_LENGTH} 个字符`;
  if (name === "." || name === "..") return "名称不能是「.」或「..」";
  const illegal = [...name].find((character) => ILLEGAL_CHARACTERS.test(character) || isControlCharacter(character));
  if (illegal !== undefined) return `名称不能包含「${shownCharacter(illegal)}」`;
  // Windows silently strips both, so a folder called "备份 " would come back as
  // "备份" and the next rename would collide with something that looks unrelated.
  if (name.endsWith(" ") || name.endsWith(".")) return "名称不能以空格或点结尾";
  if (RESERVED_DEVICE.test(name)) return `「${name}」是 Windows 保留的设备名`;
  if (kind !== "file") return null;
  const extension = EXTENSION_BY_FILE_KIND[fileKind];
  if (!name.toLowerCase().endsWith(extension)) return `文件名需要以 ${extension} 结尾`;
  if (name.length === extension.length) return "文件名不能只有扩展名";
  return null;
}

export function hasMapExtension(name: string): boolean {
  return name.toLowerCase().endsWith(MAP_EXTENSION);
}

export function hasProjectExtension(name: string): boolean {
  return name.toLowerCase().endsWith(PROJECT_EXTENSION);
}

export function hasPrefabPackageExtension(name: string): boolean {
  return name.toLowerCase().endsWith(PREFAB_PACKAGE_EXTENSION);
}

// 中文：按扩展名推断授权文件类型，未知扩展名返回 null。
export function authoringFileKind(name: string): AuthoringFileKind | null {
  if (hasProjectExtension(name)) return "project";
  if (hasMapExtension(name)) return "data";
  if (hasPrefabPackageExtension(name)) return "prefab-package";
  return null;
}

/** Every authoring file the directory UI knows how to route belongs in the tree. */
export function isFileDirectoryEntry(name: string): boolean {
  return authoringFileKind(name) !== null;
}

/** The name with `.data` on it, for a user who typed the stem alone. */
export function withMapExtension(name: string): string {
  return hasMapExtension(name) ? name : `${name}${MAP_EXTENSION}`;
}

export function withProjectExtension(name: string): string {
  return hasProjectExtension(name) ? name : `${name}${PROJECT_EXTENSION}`;
}

export function withPrefabPackageExtension(name: string): string {
  return hasPrefabPackageExtension(name) ? name : `${name}${PREFAB_PACKAGE_EXTENSION}`;
}

/** A file name split where a suffix has to go: before the extension. */
// 中文：在扩展名前切开文件名；以点开头的隐藏文件名按无扩展名处理。
export function splitFileName(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  // A leading dot is the whole name of a hidden file, not an extension.
  if (dot <= 0) return { stem: name, extension: "" };
  return { stem: name.slice(0, dot), extension: name.slice(dot) };
}

function takenSet(taken: Iterable<string>): Set<string> {
  // Case-insensitively, because the disk under these roots is: writing
  // "Map.data" beside "map.data" overwrites it rather than joining it.
  const set = new Set<string>();
  for (const name of taken) set.add(name.toLowerCase());
  return set;
}

/**
 * `name`, or the first ` (2)`, ` (3)`... variant of it nothing else holds.
 *
 * Used where a name is not the point -- a pasted copy, a duplicate -- and never
 * where the user typed one: being told a name is taken is more useful than
 * finding a file you did not name.
 */
export function freeEntryName(taken: Iterable<string>, name: string): string {
  const used = takenSet(taken);
  if (!used.has(name.toLowerCase())) return name;
  const { stem, extension } = splitFileName(name);
  for (let ordinal = 2; ordinal < 1000; ordinal += 1) {
    const candidate = `${stem} (${ordinal})${extension}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  throw new Error("无法为副本找到可用的名称");
}

/** What 创建副本 calls its result: `地图 副本.data`, then `地图 副本 2.data`. */
// 中文：副本命名规则，重名时依次追加序号。
export function copyEntryName(taken: Iterable<string>, name: string): string {
  const used = takenSet(taken);
  const { stem, extension } = splitFileName(name);
  const first = `${stem} 副本${extension}`;
  if (!used.has(first.toLowerCase())) return first;
  for (let ordinal = 2; ordinal < 1000; ordinal += 1) {
    const candidate = `${stem} 副本 ${ordinal}${extension}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  throw new Error("无法为副本找到可用的名称");
}
