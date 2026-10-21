/**
 * Where a generator's output goes, and what the buttons that send it there say.
 *
 * Both generators ask the same question -- new map, or into the one that is open
 * -- and every generated `.data` is an explicit game export. Project Save owns
 * `.cugc`; neither a container nor an imported `.data` source may be overwritten
 * by generator output.
 *
 * A map with no file behind it -- a generated preview, or an entry from the old
 * uploader -- can be appended to but not written back to, and then the picker is
 * the only honest offer. That is what `writable` decides.
 *
 * Kept out of the dialogs so the two of them cannot drift apart, and out of
 * `.tsx` so the policy is testable without a DOM.
 */

// 中文：生成器输出策略——决定输出写到哪里，以及底部按钮的文案与主次。

/** How the generated file is produced. */
// 中文：生成目标：新建空白地图，或追加到当前打开的地图。
export type BuildTarget = "blank" | "append";

/**
 * What becomes of the bytes a generator produced.
 *
 * - `preview` writes nothing: the file is compiled straight back into the
 *   viewer, and saving it is left to the ordinary 保存 that any open map has.
 * - `save` exports a standalone `.data` copy and leaves project state unchanged.
 * - `overwrite` is retained only as an input compatibility value; current UI
 *   never offers it and the app routes it through the same export-only path.
 */
// 中文：生成结果的处理方式：仅预览、导出 .data，或（兼容用的）覆盖。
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
  title: "只在查看器里打开，不写任何文件；需要文件时请显式导出 .data",
  primary: false,
};

/**
 * The buttons a generator's footer shows, in the order they are shown.
 *
 * `mapLabel` names the open map, so a button that is about to write to it can
 * say so; it is unused when nothing is open, which is also when only `blank` is
 * offered.
 */
// 中文：底部按钮列表，主按钮用于导出或新建地图。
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
  return [PREVIEW, {
    action: "save",
    label: "导出 .data",
    title: `导出包含生成内容的「${mapLabel}」游戏副本，项目与来源文件不变`,
    primary: true,
  }];
}

/** The one line the footer says about where this is going. */
// 中文：底部的一行说明，告诉用户生成内容会写到哪里。
export function generatorTargetNote(target: BuildTarget, writable: boolean, mapLabel: string): string {
  if (target === "blank") return "保存时选择位置，写出一个新的 .data 文件。";
  void writable;
  return `导出包含生成内容的「${mapLabel}」.data 副本；项目与来源文件不变。`;
}
