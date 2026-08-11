/**
 * Compile a `.data` file into the in-memory scene the viewer renders.
 *
 * The output mirrors what the old FastAPI `/imports` + `/artifacts` path
 * produced -- an `ImportedMap` plus a `LoadedScene` with `UGCA/2` actor bytes
 * and a `UGCN/1` navmesh -- but everything is derived in the browser from the
 * user's own file.  The scene key matches the Python exporter's contract hash
 * so identities stay stable across the two implementations.
 */

import { decryptUgcFile, parsePayload, DEFAULT_LIMITS, type ParseLimits } from "./parseData";
import { sha256Hex, sha256HexOfString } from "./hashes";
import {
  buildPlacement,
  encodeActorBinary,
  encodeNavmeshBinary,
  originBounds,
  placeholderBounds,
  unionBounds,
  STRIDES,
  type Bounds,
  type Placement,
} from "./encode";
import type { UgcMap } from "./types";

export interface CompiledScene {
  importedMap: {
    id: string;
    name: string;
    sourceSha256: string;
    sceneKey: string;
    revision: number;
    manifestUrl: string;
    dataExportSupported: boolean;
  };
  loadedScene: {
    manifestUrl: string;
    manifest: unknown; // SceneManifest shape; typed on the app side.
    actors: ArrayBuffer;
    navmesh: ArrayBuffer | null;
  };
  /** The exact source bytes, retained so "export" can re-save the original. */
  sourceBytes: Uint8Array;
}

const ZERO: Bounds = { min: [0, 0, 0], max: [0, 0, 0] };
/** The dye, which every record carries and `UGCA/2` already reports. */
const DYE_PARAM_COUNT = 3;

function boundsJson(b: Bounds): { min: number[]; max: number[] } {
  return { min: [...b.min], max: [...b.max] };
}

/** Canonical contract JSON hashed into the scene key (matches manifest.py). */
function canonicalContract(sourceSha256: string): string {
  return (
    "{" +
    '"actorBinaryVersion":2,' +
    '"actorCoordinateVersion":"actor-to-three-v1",' +
    '"detourCoordinateVersion":"detour-to-three-v1",' +
    '"exporterContractVersion":1,' +
    '"navmeshBinaryVersion":1,' +
    '"parserContractVersion":1,' +
    '"sceneSchemaVersion":1,' +
    `"sourceSha256":"${sourceSha256}"` +
    "}"
  );
}

function actorBounds(placements: Placement[]): Bounds {
  if (placements.length === 0) return ZERO;
  let bounds = placeholderBounds(placements[0]);
  for (let i = 1; i < placements.length; i += 1) bounds = unionBounds(bounds, placeholderBounds(placements[i]));
  return bounds;
}

/**
 * The gameplay values each actor carries after its dye, for the ones that have
 * any.
 *
 * Sparse on purpose. `UGCA/2` is a fixed 60-byte record with room for the three
 * dye floats and nothing else, and widening it would change an artifact the
 * Python exporter has goldens for -- so the tail rides on the manifest instead.
 * That is cheap because only 16 of 150 items expose a custom property at all,
 * and the game caps every one of them at 99 or 100 per map: the reference map
 * has 166 such actors out of 89,557.
 */
function customParamsOf(actors: UgcMap["actors"]): { index: number; values: number[] }[] {
  const out: { index: number; values: number[] }[] = [];
  actors.forEach((actor, index) => {
    if (actor.params.length > DYE_PARAM_COUNT) out.push({ index, values: actor.params.slice(DYE_PARAM_COUNT) });
  });
  return out;
}

export async function compileUgcData(
  sourceBytes: Uint8Array,
  displayName: string,
  limits: ParseLimits = DEFAULT_LIMITS,
): Promise<CompiledScene> {
  const sourceSha256 = await sha256Hex(sourceBytes);
  const decrypted = await decryptUgcFile(sourceBytes);
  const map = parsePayload(decrypted, limits);

  const placements = map.actors.map(buildPlacement);
  const actorsBin = encodeActorBinary(placements);
  const nav = encodeNavmeshBinary(map);

  const origins = originBounds(placements) ?? ZERO;
  const actors = actorBounds(placements);
  const navBounds = nav.bounds;
  const scene = navBounds ? unionBounds(actors, navBounds) : actors;

  const sceneKey = await sha256HexOfString(canonicalContract(sourceSha256));
  const [actorsSha, navSha] = await Promise.all([sha256Hex(actorsBin), sha256Hex(nav.bytes)]);
  const manifestUrl = `memory://scene/${sceneKey}/manifest.json`;

  const manifest = {
    schemaVersion: 1,
    sceneKey,
    sourceSha256,
    mapName: map.mapName,
    displayName,
    gameMode: map.header.gameMode,
    fileVersion: map.header.fileVersion,
    mapSize: map.mapSize,
    skyLevelNameIndex: map.skyLevelNameIndex,
    groundNameIndex: map.groundNameIndex,
    actorCount: placements.length,
    distinctItemIdCount: new Set(placements.map((p) => p.itemId)).size,
    // The relationship maps, verbatim. Not part of `canonicalContract` and so
    // not part of the scene key: it is map data the editor needs, not a term in
    // the identity of the compiled artifacts, and the `UGCA/2` record has no
    // room for a partner anyway.
    links: { pairs: map.links.pairs.map((pair) => [...pair]), groups: map.links.groups.map((group) => ({ ...group, children: [...group.children] })) },
    customParams: customParamsOf(map.actors),
    coordinateSystem: {
      world: "right-handed-y-up-meter",
      actors: "actor-to-three-v1",
      navmesh: "detour-to-three-v1",
    },
    bounds: {
      actorOrigins: boundsJson(origins),
      actors: boundsJson(actors),
      navmesh: navBounds ? boundsJson(navBounds) : null,
      scene: boundsJson(scene),
    },
    actors: {
      url: "actors.bin",
      format: "UGCA/2",
      count: placements.length,
      stride: STRIDES.UGCA_RECORD_STRIDE,
      byteLength: actorsBin.byteLength,
      sha256: actorsSha,
    },
    navmesh: {
      url: "navmesh.bin",
      format: "UGCN/1",
      tileCount: map.navmesh?.tiles.length ?? 0,
      triangleCount: nav.triangleCount,
      stride: STRIDES.UGCN_RECORD_STRIDE,
      byteLength: nav.bytes.byteLength,
      sha256: navSha,
    },
  };

  return {
    importedMap: {
      id: sourceSha256.slice(0, 16),
      name: displayName,
      sourceSha256,
      sceneKey,
      revision: 0,
      manifestUrl,
      dataExportSupported: true,
    },
    loadedScene: {
      manifestUrl,
      manifest,
      actors: actorsBin.buffer as ArrayBuffer,
      navmesh: nav.bytes.buffer as ArrayBuffer,
    },
    sourceBytes,
  };
}
