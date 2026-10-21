// 中文：原生基线（native/base.data）的不可变封装、兼容档案与三级校验。
import { sha256Hex } from "../api/sha256";
import { NATIVE_PROFILE } from "./versionRegistry";

export type NativeBaselineSource = "generated" | "imported" | "template";

export interface NativeCompatibilityProfile {
  readonly profileId: string;
  readonly profileRevision: number;
  /** A compatibility anchor, independently versioned from the product release. */
  readonly gameBuildId: string;
  readonly dataFileVersion: number;
  readonly supportedGameModes: readonly number[];
  readonly parserBuildId: string;
  readonly writerBuildId: string;
}

/**
 * The only write-capable native profile in V0.0.2.
 *
 * `gameBuildId` identifies the approved compatibility baseline.  It is not a
 * claim that a particular live-service game build was inspected at runtime.
 */
export const NATIVE_V7_DEFAULT_PROFILE: NativeCompatibilityProfile = Object.freeze({
  profileId: NATIVE_PROFILE.profileId,
  profileRevision: NATIVE_PROFILE.profileRevision,
  gameBuildId: "ugc-data-v7",
  dataFileVersion: NATIVE_PROFILE.dataFileVersion,
  supportedGameModes: Object.freeze([...NATIVE_PROFILE.supportedGameModes]),
  parserBuildId: "ugc-core-reader-v3-v7",
  writerBuildId: "ugc-core-writer-v7",
});

/**
 * Imported V6 maps remain editable through the reader's V3-V7 compatibility
 * path. The current writer may upgrade a materialized/exported copy to V7, but
 * the immutable V6 NativeBaseline and its identity stay byte-for-byte intact.
 */
export const NATIVE_V6_COMPAT_PROFILE: NativeCompatibilityProfile = Object.freeze({
  profileId: "native-v6-compat",
  profileRevision: 1,
  gameBuildId: "ugc-data-v6",
  dataFileVersion: 6,
  supportedGameModes: Object.freeze([...NATIVE_PROFILE.supportedGameModes]),
  parserBuildId: NATIVE_V7_DEFAULT_PROFILE.parserBuildId,
  writerBuildId: NATIVE_V7_DEFAULT_PROFILE.writerBuildId,
});

export const SUPPORTED_NATIVE_PROFILES = Object.freeze([
  NATIVE_V7_DEFAULT_PROFILE,
  NATIVE_V6_COMPAT_PROFILE,
] as const);

export function nativeProfileForDataFileVersion(dataFileVersion: number): NativeCompatibilityProfile | null {
  return SUPPORTED_NATIVE_PROFILES.find((profile) => profile.dataFileVersion === dataFileVersion) ?? null;
}

export interface NativeBaselineDescriptor {
  readonly source: NativeBaselineSource;
  readonly profileId: string;
  readonly profileRevision: number;
  readonly gameBuildId: string;
  readonly dataFileVersion: number;
  readonly baseGameMode: number;
  /** Parsed map-size fact when the native source exposes one. */
  readonly baseMapSize?: number;
  readonly path: "native/base.data";
  readonly byteLength: number;
  /** Unkeyed SHA-256 for byte equality and accidental-corruption detection only. */
  readonly sha256: string;
  readonly writerBuildId: string;
  readonly parserBuildId: string;
  /** Parsed source actor count when it is available to the baseline validator. */
  readonly sourceActorCount?: number;
  /** Optional digest of parser-derived source anchors. */
  readonly sourceAnchorDigest?: string;
}

export interface ParsedNativeBaselineFacts {
  readonly dataFileVersion: number;
  readonly gameMode: number;
  readonly mapSize?: number;
  readonly actorCount?: number;
  readonly sourceAnchorDigest?: string;
  readonly parserBuildId?: string;
}

export type NativeBaselineParser = (
  bytes: Uint8Array,
) => ParsedNativeBaselineFacts | Promise<ParsedNativeBaselineFacts>;

export interface NativeBaselineBuildRequest {
  readonly profile: NativeCompatibilityProfile;
  readonly gameMode: number;
}

export type NativeBaselineBuilder = (
  request: NativeBaselineBuildRequest,
) => Uint8Array | Promise<Uint8Array>;

export type NativeBaselineErrorCode =
  | "NATIVE_BASELINE_MISSING"
  | "NATIVE_BASELINE_BUILD_FAILED"
  | "NATIVE_BASELINE_DESCRIPTOR_INVALID"
  | "NATIVE_BASELINE_LENGTH_MISMATCH"
  | "NATIVE_BASELINE_DIGEST_MISMATCH"
  | "NATIVE_BASELINE_PARSE_FAILED"
  | "NATIVE_BASELINE_FACT_MISMATCH"
  | "NATIVE_BASELINE_NOT_EMPTY"
  | "NATIVE_PROFILE_UNSUPPORTED"
  | "NATIVE_PROFILE_REVISION_UNSUPPORTED"
  | "NATIVE_GAME_BUILD_UNSUPPORTED"
  | "NATIVE_FILE_VERSION_UNSUPPORTED"
  | "NATIVE_GAME_MODE_UNSUPPORTED"
  | "NATIVE_BASELINE_IMMUTABLE";

export class NativeBaselineError extends Error {
  constructor(
    readonly code: NativeBaselineErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "NativeBaselineError";
  }
}

function fail(code: NativeBaselineErrorCode, message: string, cause?: unknown): never {
  throw new NativeBaselineError(code, message, cause === undefined ? undefined : { cause });
}

function copiedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes);
}

function freezeDescriptor(descriptor: NativeBaselineDescriptor): NativeBaselineDescriptor {
  return Object.freeze({ ...descriptor });
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function validBuildId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function assertNativeBaselineDescriptor(
  descriptor: NativeBaselineDescriptor,
): void {
  if (
    descriptor === null
    || typeof descriptor !== "object"
    || !["generated", "imported", "template"].includes(descriptor.source)
    || !validBuildId(descriptor.profileId)
    || !isPositiveInteger(descriptor.profileRevision)
    || !validBuildId(descriptor.gameBuildId)
    || !isPositiveInteger(descriptor.dataFileVersion)
    || !isNonNegativeInteger(descriptor.baseGameMode)
    || descriptor.baseGameMode > 0xff
    || (descriptor.baseMapSize !== undefined && !isNonNegativeInteger(descriptor.baseMapSize))
    || descriptor.path !== "native/base.data"
    || !isNonNegativeInteger(descriptor.byteLength)
    || !validDigest(descriptor.sha256)
    || !validBuildId(descriptor.writerBuildId)
    || !validBuildId(descriptor.parserBuildId)
    || (descriptor.sourceActorCount !== undefined && !isNonNegativeInteger(descriptor.sourceActorCount))
    || (descriptor.sourceAnchorDigest !== undefined && !validDigest(descriptor.sourceAnchorDigest))
  ) {
    fail("NATIVE_BASELINE_DESCRIPTOR_INVALID", "NativeBaseline descriptor is malformed.");
  }
}

// 中文：原生基线字节边界：构造时复制，每次读取返回副本。
/**
 * An immutable byte boundary for `native/base.data`.
 *
 * Typed arrays cannot be frozen portably.  Therefore the constructor copies
 * caller-owned bytes and every read returns another copy.
 */
export class OpaqueNativeBaseline {
  readonly descriptor: NativeBaselineDescriptor;
  readonly #bytes: Uint8Array<ArrayBuffer>;

  constructor(descriptor: NativeBaselineDescriptor, bytes: Uint8Array) {
    assertNativeBaselineDescriptor(descriptor);
    this.descriptor = freezeDescriptor(descriptor);
    this.#bytes = copiedBytes(bytes);
  }

  get byteLength(): number {
    return this.#bytes.byteLength;
  }

  copyBytes(): Uint8Array<ArrayBuffer> {
    return copiedBytes(this.#bytes);
  }
}

// 中文：按 profileId 管理可用的原生兼容档。
export class NativeCompatibilityProfileRegistry {
  readonly #profiles = new Map<string, NativeCompatibilityProfile>();

  constructor(profiles: readonly NativeCompatibilityProfile[] = SUPPORTED_NATIVE_PROFILES) {
    for (const profile of profiles) {
      if (this.#profiles.has(profile.profileId)) {
        throw new Error(`Duplicate native compatibility profile: ${profile.profileId}`);
      }
      if (
        !validBuildId(profile.profileId)
        || !isPositiveInteger(profile.profileRevision)
        || !validBuildId(profile.gameBuildId)
        || !isPositiveInteger(profile.dataFileVersion)
        || !validBuildId(profile.parserBuildId)
        || !validBuildId(profile.writerBuildId)
        || profile.supportedGameModes.length === 0
        || profile.supportedGameModes.some((mode) => !isNonNegativeInteger(mode) || mode > 0xff)
        || new Set(profile.supportedGameModes).size !== profile.supportedGameModes.length
      ) {
        throw new Error(`Malformed native compatibility profile: ${profile.profileId}`);
      }
      this.#profiles.set(profile.profileId, Object.freeze({
        ...profile,
        supportedGameModes: Object.freeze([...profile.supportedGameModes]),
      }));
    }
  }

  get(profileId: string): NativeCompatibilityProfile | undefined {
    return this.#profiles.get(profileId);
  }

  require(profileId: string): NativeCompatibilityProfile {
    const profile = this.get(profileId);
    if (!profile) fail("NATIVE_PROFILE_UNSUPPORTED", `Unsupported native profile: ${profileId}.`);
    return profile;
  }

  list(): readonly NativeCompatibilityProfile[] {
    return Object.freeze([...this.#profiles.values()]);
  }
}

export const DEFAULT_NATIVE_PROFILE_REGISTRY = new NativeCompatibilityProfileRegistry();

export interface NativeBaselineValidityOptions {
  readonly parser: NativeBaselineParser;
  readonly requireEmpty?: boolean;
}

/** Layer 1: bytes, descriptor, digest and parser-observed facts agree. */
export async function validateNativeBaselineValidity(
  baseline: OpaqueNativeBaseline,
  options: NativeBaselineValidityOptions,
): Promise<ParsedNativeBaselineFacts> {
  if (!(baseline instanceof OpaqueNativeBaseline)) {
    fail("NATIVE_BASELINE_MISSING", "A NativeBaseline is required.");
  }
  const descriptor = baseline.descriptor;
  assertNativeBaselineDescriptor(descriptor);
  const bytes = baseline.copyBytes();
  if (bytes.byteLength !== descriptor.byteLength) {
    fail(
      "NATIVE_BASELINE_LENGTH_MISMATCH",
      `NativeBaseline length is ${bytes.byteLength}; descriptor requires ${descriptor.byteLength}.`,
    );
  }
  const digest = await sha256Hex(bytes.buffer);
  if (digest !== descriptor.sha256) {
    fail("NATIVE_BASELINE_DIGEST_MISMATCH", "NativeBaseline SHA-256 does not match its descriptor.");
  }

  let facts: ParsedNativeBaselineFacts;
  try {
    facts = await options.parser(copiedBytes(bytes));
  } catch (error) {
    fail("NATIVE_BASELINE_PARSE_FAILED", "NativeBaseline parser rejected the opaque bytes.", error);
  }
  if (
    !isPositiveInteger(facts.dataFileVersion)
    || !isNonNegativeInteger(facts.gameMode)
    || facts.gameMode > 0xff
    || (facts.mapSize !== undefined && !isNonNegativeInteger(facts.mapSize))
    || (facts.actorCount !== undefined && !isNonNegativeInteger(facts.actorCount))
    || (facts.sourceAnchorDigest !== undefined && !validDigest(facts.sourceAnchorDigest))
  ) {
    fail("NATIVE_BASELINE_PARSE_FAILED", "NativeBaseline parser returned malformed facts.");
  }
  if (
    facts.dataFileVersion !== descriptor.dataFileVersion
    || facts.gameMode !== descriptor.baseGameMode
    || (descriptor.baseMapSize !== undefined && facts.mapSize !== descriptor.baseMapSize)
    || (descriptor.sourceActorCount !== undefined && facts.actorCount !== descriptor.sourceActorCount)
    || (descriptor.sourceAnchorDigest !== undefined && facts.sourceAnchorDigest !== descriptor.sourceAnchorDigest)
    || (facts.parserBuildId !== undefined && facts.parserBuildId !== descriptor.parserBuildId)
  ) {
    fail("NATIVE_BASELINE_FACT_MISMATCH", "NativeBaseline descriptor disagrees with parser-observed facts.");
  }
  if (options.requireEmpty && facts.actorCount !== 0) {
    fail("NATIVE_BASELINE_NOT_EMPTY", "The generated NativeBaseline is not an empty native map.");
  }
  return Object.freeze({ ...facts });
}

/** Layer 2: the descriptor is covered by an installed write-capable profile. */
export function validateNativeBaselineSupport(
  descriptor: NativeBaselineDescriptor,
  registry: NativeCompatibilityProfileRegistry = DEFAULT_NATIVE_PROFILE_REGISTRY,
): NativeCompatibilityProfile {
  assertNativeBaselineDescriptor(descriptor);
  const profile = registry.require(descriptor.profileId);
  if (descriptor.profileRevision !== profile.profileRevision) {
    fail(
      "NATIVE_PROFILE_REVISION_UNSUPPORTED",
      `Native profile revision ${descriptor.profileRevision} is unsupported.`,
    );
  }
  if (descriptor.gameBuildId !== profile.gameBuildId) {
    fail("NATIVE_GAME_BUILD_UNSUPPORTED", `Native game build ${descriptor.gameBuildId} is unsupported.`);
  }
  if (descriptor.dataFileVersion !== profile.dataFileVersion) {
    fail(
      "NATIVE_FILE_VERSION_UNSUPPORTED",
      `Native file version ${descriptor.dataFileVersion} is unsupported by ${profile.profileId}.`,
    );
  }
  if (
    descriptor.parserBuildId !== profile.parserBuildId
    || descriptor.writerBuildId !== profile.writerBuildId
  ) {
    fail("NATIVE_GAME_BUILD_UNSUPPORTED", "Native parser/writer build identity is unsupported.");
  }
  if (!profile.supportedGameModes.includes(descriptor.baseGameMode)) {
    fail(
      "NATIVE_GAME_MODE_UNSUPPORTED",
      `Native game mode ${descriptor.baseGameMode} is unsupported by ${profile.profileId}.`,
    );
  }
  return profile;
}

export interface ProjectSettingsOverlay {
  readonly gameMode?: number;
  /** Supplying any of these fields requests an in-place baseline switch. */
  readonly nativeProfileId?: string;
  readonly nativeProfileRevision?: number;
  readonly gameBuildId?: string;
  readonly dataFileVersion?: number;
  readonly [key: string]: unknown;
}

/**
 * Layer 3: project settings may be applied to an export copy under this
 * profile.  This function deliberately returns no bytes and never rewrites the
 * baseline descriptor.
 */
export function validateNativeBaselineApplicability(
  baseline: OpaqueNativeBaseline,
  overlay: ProjectSettingsOverlay,
  registry: NativeCompatibilityProfileRegistry = DEFAULT_NATIVE_PROFILE_REGISTRY,
): void {
  const descriptor = baseline.descriptor;
  const profile = validateNativeBaselineSupport(descriptor, registry);
  const immutableSwitchRequested = (
    (overlay.nativeProfileId !== undefined && overlay.nativeProfileId !== descriptor.profileId)
    || (overlay.nativeProfileRevision !== undefined && overlay.nativeProfileRevision !== descriptor.profileRevision)
    || (overlay.gameBuildId !== undefined && overlay.gameBuildId !== descriptor.gameBuildId)
    || (overlay.dataFileVersion !== undefined && overlay.dataFileVersion !== descriptor.dataFileVersion)
  );
  if (immutableSwitchRequested) {
    fail(
      "NATIVE_BASELINE_IMMUTABLE",
      "Project settings cannot switch NativeBaseline profile, build, or file version in place.",
    );
  }
  const gameMode = overlay.gameMode ?? descriptor.baseGameMode;
  if (!isNonNegativeInteger(gameMode) || gameMode > 0xff || !profile.supportedGameModes.includes(gameMode)) {
    fail("NATIVE_GAME_MODE_UNSUPPORTED", `Project game mode ${String(gameMode)} is not applicable.`);
  }
}

export interface ValidateNativeBaselineOptions extends NativeBaselineValidityOptions {
  readonly registry?: NativeCompatibilityProfileRegistry;
  readonly projectSettings?: ProjectSettingsOverlay;
}

// 中文：编辑/导出前依次校验 Valid、Supported、Applicable。
/** Complete Valid -> Supported -> Applicable gate used before editing/export. */
export async function validateNativeBaseline(
  baseline: OpaqueNativeBaseline,
  options: ValidateNativeBaselineOptions,
): Promise<ParsedNativeBaselineFacts> {
  const facts = await validateNativeBaselineValidity(baseline, options);
  validateNativeBaselineSupport(baseline.descriptor, options.registry);
  validateNativeBaselineApplicability(baseline, options.projectSettings ?? {}, options.registry);
  return facts;
}

export interface CreateNativeBaselineOptions {
  readonly profileId?: string;
  readonly gameMode: number;
  readonly source: Exclude<NativeBaselineSource, "imported">;
  readonly builder: NativeBaselineBuilder;
  readonly parser: NativeBaselineParser;
  readonly registry?: NativeCompatibilityProfileRegistry;
  readonly requireEmpty?: boolean;
}

// 中文：构建并完整校验新的原生基线，失败则不返回任何字节。
/** Build, describe, copy and fully validate a new opaque baseline transaction. */
export async function createNativeBaseline(
  options: CreateNativeBaselineOptions,
): Promise<OpaqueNativeBaseline> {
  const registry = options.registry ?? DEFAULT_NATIVE_PROFILE_REGISTRY;
  const profile = registry.require(options.profileId ?? NATIVE_V7_DEFAULT_PROFILE.profileId);
  if (!profile.supportedGameModes.includes(options.gameMode)) {
    fail("NATIVE_GAME_MODE_UNSUPPORTED", `Native game mode ${options.gameMode} is unsupported.`);
  }
  let built: Uint8Array;
  try {
    built = await options.builder({ profile, gameMode: options.gameMode });
  } catch (error) {
    fail("NATIVE_BASELINE_BUILD_FAILED", "NativeBaseline builder failed.", error);
  }
  if (!(built instanceof Uint8Array)) {
    fail("NATIVE_BASELINE_BUILD_FAILED", "NativeBaseline builder did not return bytes.");
  }
  const bytes = copiedBytes(built);
  const descriptor: NativeBaselineDescriptor = {
    source: options.source,
    profileId: profile.profileId,
    profileRevision: profile.profileRevision,
    gameBuildId: profile.gameBuildId,
    dataFileVersion: profile.dataFileVersion,
    baseGameMode: options.gameMode,
    path: "native/base.data",
    byteLength: bytes.byteLength,
    sha256: await sha256Hex(bytes.buffer),
    writerBuildId: profile.writerBuildId,
    parserBuildId: profile.parserBuildId,
  };
  const baseline = new OpaqueNativeBaseline(descriptor, bytes);
  await validateNativeBaseline(baseline, {
    parser: options.parser,
    registry,
    requireEmpty: options.requireEmpty ?? true,
    projectSettings: { gameMode: options.gameMode },
  });
  return baseline;
}

export interface ImportNativeBaselineOptions {
  readonly bytes: Uint8Array;
  readonly descriptor: NativeBaselineDescriptor;
  readonly parser: NativeBaselineParser;
  readonly registry?: NativeCompatibilityProfileRegistry;
}

// 中文：导入时复制字节并校验后才对外暴露不可变基线。
/** Copy and fully validate imported bytes before exposing an opaque baseline. */
export async function importNativeBaseline(
  options: ImportNativeBaselineOptions,
): Promise<OpaqueNativeBaseline> {
  const baseline = new OpaqueNativeBaseline(options.descriptor, options.bytes);
  await validateNativeBaseline(baseline, {
    parser: options.parser,
    registry: options.registry,
    projectSettings: { gameMode: options.descriptor.baseGameMode },
  });
  return baseline;
}
