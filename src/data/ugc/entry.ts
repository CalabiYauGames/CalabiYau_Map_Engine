/**
 * Entry point for the protected parser pack.
 *
 * This module is bundled by `obfuscate/build-parser.mjs` into a single IIFE,
 * heavily obfuscated, then AES-256-GCM encrypted into `generated/ugc.pack`.
 * The compiler worker decrypts the pack at runtime and imports it, so the
 * `.data` decryption/parsing logic never ships as readable source in the app
 * bundle.  Nothing here is exported for direct use by the app.
 */

import { compileUgcData } from "./compile";
import { DEFAULT_LIMITS, type ParseLimits } from "./parseData";

export interface PackApi {
  compile(sourceBytes: Uint8Array, displayName: string, limits?: ParseLimits): ReturnType<typeof compileUgcData>;
  defaultLimits: ParseLimits;
}

export const compile: PackApi["compile"] = (sourceBytes, displayName, limits = DEFAULT_LIMITS) =>
  compileUgcData(sourceBytes, displayName, limits);

export const defaultLimits = DEFAULT_LIMITS;
