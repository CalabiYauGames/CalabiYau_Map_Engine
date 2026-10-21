// 中文：加载 icon-v1 索引，图标本身由浏览器在需要时按 URL 拉取。
import { requestJson } from "./client";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
import type { IconLibraryIndex } from "./contracts";

export const ICON_INDEX_URL = "/artifacts/icon-v1/index.json";
// `entry.url` is relative to the artifact root, not to the index's own folder.
const ARTIFACT_BASE = "/artifacts/";

// 中文：ItemID / CardId 到图标 URL 的映射。
export interface IconLibrary {
  /** Where each item or MOSA card icon is, by ItemID or CardId. */
  urlById: Map<number, string>;
}

/**
 * Load the index of baked item and MOSA card icons.
 *
 * Only the index is fetched. The icons themselves are ordinary images the
 * browser pulls when an `<img>` that names one comes into view, so a palette
 * scrolled through a hundred rows costs the handful on screen rather than the
 * whole library -- which is the reason they are files rather than one atlas.
 *
 * Like every other baked library this one is optional: without it the palette
 * lists the same items under the same names, just without their pictures.
 */
// 中文：加载图标索引；缺失时仅缺少图标，不影响物品列表。
export async function loadIconLibrary(signal?: AbortSignal): Promise<ArtifactResult<IconLibrary>> {
  try {
    const index = await requestJson<IconLibraryIndex>(ICON_INDEX_URL, REVALIDATE, signal);
    if (index?.schemaVersion !== 1) return invalid(versionMismatch("图标库", index, 1, "icons"));
    if (!Array.isArray(index.icons)) {
      return invalid("图标库索引缺少 icons 字段，请重新运行 python -m tools.map_baker icons");
    }
    const urlById = new Map<number, string>();
    for (const icon of index.icons) {
      if (Number.isInteger(icon.id) && icon.url) urlById.set(icon.id, ARTIFACT_BASE + icon.url);
    }
    return loaded({ urlById });
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "图标库");
  }
}
