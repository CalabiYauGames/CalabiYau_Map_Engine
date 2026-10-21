// 中文：首次保存前生成新项目的空白 NativeBaseline（不直接写文件系统）。
import { buildMapFromActors, type BuiltMap } from "../../data/compileInWorker";
import { PAYLOAD_MAP_NAME, type MapSettings } from "../../tools/mapSettings";

/**
 * Build the opaque native baseline for a new project before its first CUGC write.
 *
 * The bytes come from the same protected worker every other writer uses, from
 * exactly the settings the 地图设置 panel holds -- so a new project is the map
 * that panel describes, with nothing in it yet. The payload keeps the constant
 * name the game writes and the player-visible name rides on the file name; see
 * `tools/mapSettings` for why that split exists.
 *
 * This boundary deliberately performs no filesystem write. The caller must
 * compile/read the returned bytes back, validate the NativeBaseline profile,
 * and only then publish the draft ProjectModel. Save later writes `.cugc`;
 * `.data` remains an explicit export artifact.
 */
// 中文：这里不写盘，由调用方回读校验后才发布草稿模型。
export async function buildBlankNativeBaseline(settings: MapSettings): Promise<BuiltMap> {
  return buildMapFromActors([], {
    gameMode: settings.gameMode,
    mapSize: settings.mapSize,
    mapName: PAYLOAD_MAP_NAME,
    skyLevelNameIndex: settings.skyLevelNameIndex,
    groundNameIndex: settings.groundNameIndex,
  });
}
