/**
 * Where a generator's output goes, and what the buttons that send it there say.
 *
 * Both generators ask the same question -- new map, or into the one that is open
 * -- and the answer decides what "save" can even mean. A new map has no file
 * yet, so the only save is a picker. An append does have one: the map on screen
 * came from a file, and the whole point of appending to it is that the blocks
 * end up *in* that map. So the append offers both, named for what they do to
 * that file rather than both called 保存 -- which is the bug this table exists to
 * make impossible: a button labelled 生成并保存 that wrote a fresh file somewhere
 * else and left the map it claimed to append to untouched.
 *
 * A map with no file behind it -- a generated preview, or an entry from the old
 * uploader -- can be appended to but not written back to, and then the picker is
 * the only honest offer. That is what `writable` decides.
 *
 * Kept out of the dialogs so the two of them cannot drift apart, and out of
 * `.tsx` so the policy is testable without a DOM.
 */

/** How the generated file is produced. */
export type BuildTarget = "blank" | "append";

/**
 * What becomes of the bytes a generator produced.
 *
 * - `preview` writes nothing: the file is compiled straight back into the
 *   viewer, and saving it is left to the ordinary 保存 that any open map has.
 * - `save` puts it in a file of its own -- beside the current map for an append,
 *   or wherever the picker lands for a new map -- and leaves the original alone.
 * - `overwrite` writes it back over the map it was appended to, which is what
 *   保存 means everywhere else in this app.
 */
export type GeneratorAction = "preview" | "save" | "overwrite";

export interface GeneratorActionButton {
  action: GeneratorAction;
  label: string;
  /** The button's tooltip: which file this ends up in, in as many words. */
  title: string;
  /** The one the dialog styles as its primary command. */
  primary: boolean;
}

const PREVIEW: GeneratorActionButton = {
  action: "preview",
  label: "生成并预览",
  title: "只在查看器里打开，不写任何文件；之后可以保存或另存为",
  primary: false,
};

/**
 * The buttons a generator's footer shows, in the order they are shown.
 *
 * `mapLabel` names the open map, so a button that is about to write to it can
 * say so; it is unused when nothing is open, which is also when only `blank` is
 * offered.
 */
export function generatorActions(
  target: BuildTarget,
  writable: boolean,
  mapLabel: string,
): GeneratorActionButton[] {
  if (target === "blank") {
    return [PREVIEW, {
      action: "save",
      label: "生成并保存",
      title: "选择位置，保存为新的 .data 文件",
      primary: true,
    }];
  }
  if (!writable) {
    return [PREVIEW, {
      action: "save",
      label: "生成并保存",
      title: "当前地图没有可写回的源文件，将保存为新的 .data 文件",
      primary: true,
    }];
  }
  return [PREVIEW, {
    action: "save",
    label: "另存副本",
    title: `在「${mapLabel}」旁边新建一个地图文件并打开它，原文件不变`,
    primary: false,
  }, {
    action: "overwrite",
    label: "写回地图",
    title: `把方块写回「${mapLabel}」自己的文件，与编辑器的保存（Ctrl+S）一样`,
    primary: true,
  }];
}

/** The one line the footer says about where this is going. */
export function generatorTargetNote(target: BuildTarget, writable: boolean, mapLabel: string): string {
  if (target === "blank") return "保存时选择位置，写出一个新的 .data 文件。";
  return writable
    ? `写回「${mapLabel}」自己的文件，或另存为同目录下的副本。`
    : "当前地图没有可写回的源文件，只能另存为新文件。";
}
