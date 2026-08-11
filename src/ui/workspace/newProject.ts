import type { MapSource } from "../../api/contracts";
import { buildMapFromActors } from "../../data/compileInWorker";
import { createMapFile } from "../../fs/mapRoots";
import { mapFileName, PAYLOAD_MAP_NAME, type MapSettings } from "../../tools/mapSettings";

/**
 * Write an empty map into a folder of the tree.
 *
 * The bytes come from the same protected worker every other writer uses, from
 * exactly the settings the 地图设置 panel holds -- so a new project is the map
 * that panel describes, with nothing in it yet. The payload keeps the constant
 * name the game writes and the player-visible name rides on the file name; see
 * `tools/mapSettings` for why that split exists.
 *
 * The timestamp is passed in rather than taken here so the caller can name a
 * batch of files from one clock reading, and so a test can pin it.
 */
export async function createBlankProject(
  directoryId: string,
  settings: MapSettings,
  at: Date,
): Promise<MapSource> {
  const written = await buildMapFromActors([], {
    gameMode: settings.gameMode,
    mapSize: settings.mapSize,
    mapName: PAYLOAD_MAP_NAME,
    skyLevelNameIndex: settings.skyLevelNameIndex,
    groundNameIndex: settings.groundNameIndex,
  });
  return createMapFile(directoryId, mapFileName(settings, at), written.bytes);
}
