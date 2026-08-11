/**
 * Entry point for the protected parser pack.
 *
 * This module is bundled by `obfuscate/build-parser.mjs` into a single IIFE,
 * heavily obfuscated, then AES-256-GCM encrypted into `generated/ugc.pack`.
 * The compiler worker decrypts the pack at runtime and imports it, so the
 * `.data` decryption/parsing logic never ships as readable source in the app
 * bundle.  Nothing here is exported for direct use by the app.
 *
 * Writing lives here for the same reason reading does: the SHA-1/MD5/AES
 * envelope and the payload layout are the same secret in both directions.
 */

import { compileUgcData } from "./compile";
import { DEFAULT_LIMITS, type ParseLimits } from "./parseData";
import {
  appendBlocks,
  applyEdits,
  buildBlankMap,
  writeMapFromSpecs,
  DEFAULT_BLANK_MAP,
  type ActorBatches,
  type ActorSpec,
  type AppendResult,
  type BlankMapOptions,
  type EditPlan,
  type EditResult,
  type ItemParamTable,
  type WrittenMap,
} from "./writer";
import type { MapLinks } from "./types";

export interface PackApi {
  compile(sourceBytes: Uint8Array, displayName: string, limits?: ParseLimits): ReturnType<typeof compileUgcData>;
  build(request: BuildRequest): Promise<WrittenMap>;
  defaultLimits: ParseLimits;
  defaultBlankMap: BlankMapOptions;
}

/**
 * Start from nothing, append to a file, or rewrite one the caller already has.
 *
 * One request rather than three calls because a caller decides between them
 * from UI state, and the worker protocol should not grow a message type per
 * variant. The blank form takes either a generator's packed batch -- one, or a
 * list when the generator mixes record modes -- or the editor's list of
 * individual actors.
 *
 * `itemParams` rides along on the two batch forms because a batch names only an
 * ItemID per actor; the editor's forms carry each actor's parameters instead.
 */
export type BuildRequest =
  | { target: "blank"; batch: ActorBatches; options?: Partial<BlankMapOptions> }
  | { target: "blank"; actors: readonly ActorSpec[]; options?: Partial<BlankMapOptions>; links?: MapLinks }
  | { target: "append"; batch: ActorBatches; sourceBytes: Uint8Array; itemParams?: ItemParamTable }
  | { target: "edit"; sourceBytes: Uint8Array; plan: EditPlan };

export const compile: PackApi["compile"] = (sourceBytes, displayName, limits = DEFAULT_LIMITS) =>
  compileUgcData(sourceBytes, displayName, limits);

export const build: PackApi["build"] = (request): Promise<WrittenMap | AppendResult | EditResult> => {
  if (request.target === "edit") return applyEdits(request.sourceBytes, request.plan);
  if (request.target === "append") return appendBlocks(request.sourceBytes, request.batch, request.itemParams);
  const options = { ...DEFAULT_BLANK_MAP, ...request.options };
  return "batch" in request
    ? buildBlankMap(request.batch, options)
    : writeMapFromSpecs(request.actors, options, request.links);
};

export const defaultLimits = DEFAULT_LIMITS;
export const defaultBlankMap = DEFAULT_BLANK_MAP;
