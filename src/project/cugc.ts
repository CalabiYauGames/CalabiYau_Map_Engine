// 中文：CUGC 容器读写——ZIP 清单校验、加密封装与载荷编解码。
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from "fflate";
import { sha256Hex } from "../api/sha256";
import {
  encryptedContainerByteLength,
  openEncryptedContainer,
  sealEncryptedContainer,
} from "./encryptedContainer";
import {
  assertNativeBaselineDescriptor,
  DEFAULT_NATIVE_PROFILE_REGISTRY,
  OpaqueNativeBaseline,
  validateNativeBaseline,
  type NativeBaselineDescriptor,
  type NativeBaselineParser,
  type NativeCompatibilityProfileRegistry,
  type ProjectSettingsOverlay,
} from "./nativeBaseline";
import { CUGC_CONTAINER_VERSION, CUGC_SCHEMA_VERSION, LEGACY_CUGC_SCHEMA_VERSION } from "./versionRegistry";
import { canUseCugcWorker, cugcWorker, ownedDecoded, wirePayload } from "./cugcWorker";

export type CugcJsonPrimitive = string | number | boolean | null;
export type CugcJsonValue =
  | CugcJsonPrimitive
  | readonly CugcJsonValue[]
  | { readonly [key: string]: CugcJsonValue };
export interface CugcJsonObject {
  readonly [key: string]: CugcJsonValue;
}

export interface CugcActorChunk {
  readonly actorCount: number;
  readonly bytes: Uint8Array;
}

export interface CugcOptionalEntry {
  /** Only passive `assets/*` and non-authoritative `meta/*` paths are accepted. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface CugcCreatedBy {
  readonly app: string;
  readonly packageVersion: string;
  readonly commit: string;
}

// 中文：持久化 DTO，独立于 ProjectModel 实现，便于适配任意不可变快照。
/**
 * Persistence DTO deliberately independent of ProjectModel implementation.
 * An adapter can compose this from any immutable project snapshot.
 */
export interface CugcProjectPayload {
  readonly projectId: string;
  readonly persistedRevision: number;
  readonly commitId: string;
  readonly createdBy: CugcCreatedBy;
  readonly requiredFeatures?: readonly string[];
  readonly project: CugcJsonObject;
  readonly actorChunks: readonly CugcActorChunk[];
  readonly prefabDefinitions?: CugcJsonObject;
  readonly nativeBaseline: OpaqueNativeBaseline;
  readonly optionalEntries?: readonly CugcOptionalEntry[];
}

export type CugcEntryKind = "project" | "actors" | "prefabs" | "native" | "asset" | "meta";

export interface CugcEntryDescriptor {
  readonly path: string;
  readonly kind: CugcEntryKind;
  readonly bytes: number;
  /** Unkeyed SHA-256 for equality and accidental-corruption detection only. */
  readonly sha256: string;
  readonly actorCount?: number;
}

export interface CugcManifest {
  readonly format: "cugc";
  readonly containerVersion: number;
  readonly schemaVersion: string;
  readonly projectId: string;
  readonly persistedRevision: number;
  readonly commitId: string;
  readonly createdBy: CugcCreatedBy;
  readonly nativeBase: NativeBaselineDescriptor;
  readonly requiredFeatures: readonly string[];
  readonly entries: readonly CugcEntryDescriptor[];
}

export const CUGC_BASE_REQUIRED_FEATURES = Object.freeze([
  "project-model-v1",
  "prefab-ref-v1",
] as const);
export const CUGC_PREFAB_UGCP_METADATA_FEATURE = "prefab-ugcp-metadata-v1" as const;
export const CUGC_KNOWN_REQUIRED_FEATURES = Object.freeze([
  ...CUGC_BASE_REQUIRED_FEATURES,
  CUGC_PREFAB_UGCP_METADATA_FEATURE,
] as const);

const MIB = 1_048_576;

/** Defaults are conservative implementation baselines until ADR-002 is approved. */
export interface CugcLimits {
  readonly maxInputBytes: number;
  readonly maxEntries: number;
  readonly maxEntryBytes: number;
  readonly maxExpandedBytes: number;
  readonly maxCompressionRatio: number;
  readonly maxManifestBytes: number;
  readonly maxJsonEntryBytes: number;
  readonly maxJsonDepth: number;
  readonly maxJsonKeys: number;
  readonly maxJsonStringLength: number;
  readonly maxPathBytes: number;
  readonly maxOptionalEntryBytes: number;
  readonly maxMetadataEntryBytes: number;
  readonly maxImageDimension: number;
  readonly maxImagePixels: number;
  readonly maxActorChunks: number;
  readonly maxActors: number;
}

/**
 * JSON keys one `ActorSpec` costs inside `project/project.json`.
 *
 * `transform` contributes `mode`, `location`, `rotation`/`scale` (4 keys), plus
 * `itemId`, `color` and `params` on the Actor itself. Round up for headroom.
 */
const ACTOR_JSON_KEYS = 8;

/** Keys the project envelope, manifest mirror and per-plan wrappers add. */
const JSON_KEY_OVERHEAD = 4_096;

/**
 * Hard ceiling on JSON keys, independent of `maxActors`.
 *
 * The key quota guards parsing cost, not payload size: every key becomes a live
 * JS property, so a 32 MiB blob of `{"a":0,"b":0,...}` explodes into millions of
 * properties long before the byte quota notices. Deriving the number purely from
 * `maxActors` put it at 16M, which no input can reach -- the byte quota alone
 * admits roughly 5.5M keys at six bytes each -- so it stopped guarding anything.
 * This ceiling is low enough to fire on that payload and still far above any map
 * that fits in `maxJsonEntryBytes`.
 */
const JSON_KEY_CEILING = 4_000_000;

export const DEFAULT_CUGC_LIMITS: CugcLimits = Object.freeze({
  maxInputBytes: 512 * MIB,
  maxEntries: 4_096,
  maxEntryBytes: 512 * MIB,
  maxExpandedBytes: 1_024 * MIB,
  maxCompressionRatio: 1_000,
  maxManifestBytes: 1 * MIB,
  maxJsonEntryBytes: 32 * MIB,
  maxJsonDepth: 96,
  // The edit-plan chain in project.json holds one ActorSpec per placed Actor, so
  // this quota has to scale with `maxActors`. It used to be a flat 250_000,
  // which at ~7 keys per Actor only survived about 35k Actors -- an order of
  // magnitude below what the editor builds in one sitting, so a large but
  // perfectly ordinary map failed to save with CUGC_JSON_LIMIT_EXCEEDED.
  maxJsonKeys: Math.min(2_000_000 * ACTOR_JSON_KEYS + JSON_KEY_OVERHEAD, JSON_KEY_CEILING),
  // UGCP canonical bytes can exceed 8 MiB after base64 expansion.
  maxJsonStringLength: 16 * MIB,
  maxPathBytes: 512,
  maxOptionalEntryBytes: 16 * MIB,
  maxMetadataEntryBytes: 4 * MIB,
  maxImageDimension: 8_192,
  maxImagePixels: 32 * MIB,
  maxActorChunks: 2_048,
  maxActors: 2_000_000,
});

export type CugcErrorCode =
  | "CUGC_INPUT_TOO_LARGE"
  | "CUGC_ENVELOPE_INVALID"
  | "CUGC_NOT_ZIP"
  | "CUGC_ZIP_INVALID"
  | "CUGC_ZIP_UNSUPPORTED"
  | "CUGC_TOO_MANY_ENTRIES"
  | "CUGC_ENTRY_TOO_LARGE"
  | "CUGC_EXPANDED_TOO_LARGE"
  | "CUGC_COMPRESSION_RATIO_EXCEEDED"
  | "CUGC_PATH_INVALID"
  | "CUGC_PATH_DUPLICATE"
  | "CUGC_PATH_CASE_CONFLICT"
  | "CUGC_ENTRY_UNDECLARED"
  | "CUGC_ENTRY_MISSING"
  | "CUGC_ENTRY_LENGTH_MISMATCH"
  | "CUGC_ENTRY_DIGEST_MISMATCH"
  | "CUGC_MANIFEST_INVALID"
  | "CUGC_FORMAT_UNSUPPORTED"
  | "CUGC_CONTAINER_VERSION_UNSUPPORTED"
  | "CUGC_SCHEMA_VERSION_INVALID"
  | "CUGC_SCHEMA_FUTURE_MAJOR"
  | "CUGC_SCHEMA_UNSUPPORTED"
  | "CUGC_JSON_INVALID"
  | "CUGC_JSON_LIMIT_EXCEEDED"
  | "CUGC_ACTIVE_CONTENT"
  | "CUGC_OPTIONAL_ENTRY_UNSUPPORTED"
  | "CUGC_IMAGE_QUOTA_EXCEEDED"
  | "CUGC_ACTOR_QUOTA_EXCEEDED"
  | "CUGC_NATIVE_BASE_INVALID";

// 中文：所有容器级读取失败的统一错误类型，携带稳定错误码与条目路径。
export class CugcFormatError extends Error {
  constructor(
    readonly code: CugcErrorCode,
    message: string,
    readonly entryPath?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CugcFormatError";
  }
}

function fail(code: CugcErrorCode, message: string, entryPath?: string, cause?: unknown): never {
  throw new CugcFormatError(
    code,
    message,
    entryPath,
    cause === undefined ? undefined : { cause },
  );
}

function limitsWith(overrides?: Partial<CugcLimits>): CugcLimits {
  const limits = Object.freeze({ ...DEFAULT_CUGC_LIMITS, ...overrides });
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`Invalid CUGC limit ${name}: ${String(value)}.`);
    }
  }
  return limits;
}

function copiedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes);
}

function validUuid(value: unknown): value is string {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function validShortString(value: unknown, maximum = 256): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

const encoder = new TextEncoder();

/** Validate a canonical POSIX relative archive path without repairing input. */
export function validateCugcPath(path: string, maxPathBytes = DEFAULT_CUGC_LIMITS.maxPathBytes): string {
  if (
    typeof path !== "string"
    || path.length === 0
    || path.includes("\0")
    || path.includes("\\")
    || path.startsWith("/")
    || /^[a-zA-Z]:/.test(path)
    || path !== path.normalize("NFC")
    || encoder.encode(path).byteLength > maxPathBytes
  ) {
    fail("CUGC_PATH_INVALID", `Invalid CUGC entry path: ${JSON.stringify(path)}.`, path);
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    fail("CUGC_PATH_INVALID", `Ambiguous CUGC entry path: ${JSON.stringify(path)}.`, path);
  }
  return path;
}

function pathCollisionKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

function assertNoPathCollision(path: string, seen: Map<string, string>): void {
  const key = pathCollisionKey(path);
  const previous = seen.get(key);
  if (previous === path) fail("CUGC_PATH_DUPLICATE", `Duplicate CUGC entry path: ${path}.`, path);
  if (previous !== undefined) {
    fail("CUGC_PATH_CASE_CONFLICT", `Case-conflicting CUGC paths: ${previous} and ${path}.`, path);
  }
  seen.set(key, path);
}

function allowedPayloadPath(path: string): boolean {
  return path === "project/project.json"
    || path === "prefabs/definitions.json"
    || path === "native/base.data"
    || /^actors\/chunk-[0-9]{6}\.bin$/.test(path)
    || path.startsWith("assets/")
    || path.startsWith("meta/");
}

function kindForPath(path: string): CugcEntryKind {
  if (path === "project/project.json") return "project";
  if (path === "prefabs/definitions.json") return "prefabs";
  if (path === "native/base.data") return "native";
  if (path.startsWith("actors/")) return "actors";
  if (path.startsWith("assets/")) return "asset";
  if (path.startsWith("meta/")) return "meta";
  return fail("CUGC_PATH_INVALID", `Unsupported CUGC payload path: ${path}.`, path);
}

interface JsonScanResult {
  readonly keys: number;
  readonly maximumDepth: number;
  readonly maximumStringLength: number;
}

/** Lexically bound nesting and strings before calling JSON.parse. */
function scanJson(text: string, limits: CugcLimits, path: string): JsonScanResult {
  let depth = 0;
  let maximumDepth = 0;
  let keys = 0;
  let maximumStringLength = 0;
  let inString = false;
  let escaped = false;
  let stringStart = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        inString = false;
        const length = index - stringStart;
        maximumStringLength = Math.max(maximumStringLength, length);
        if (length > limits.maxJsonStringLength) {
          fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON string is too long in ${path}.`, path);
        }
        let next = index + 1;
        while (next < text.length && /\s/.test(text[next])) next += 1;
        if (text[next] === ":") {
          keys += 1;
          if (keys > limits.maxJsonKeys) {
            fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON key quota exceeded in ${path}.`, path);
          }
        }
      }
      continue;
    }
    if (character === '"') {
      inString = true;
      stringStart = index + 1;
    } else if (character === "{" || character === "[") {
      depth += 1;
      maximumDepth = Math.max(maximumDepth, depth);
      if (depth > limits.maxJsonDepth) {
        fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON nesting quota exceeded in ${path}.`, path);
      }
    } else if (character === "}" || character === "]") {
      depth -= 1;
      if (depth < 0) fail("CUGC_JSON_INVALID", `Unbalanced JSON in ${path}.`, path);
    }
  }
  if (inString || depth !== 0) fail("CUGC_JSON_INVALID", `Truncated JSON in ${path}.`, path);
  return { keys, maximumDepth, maximumStringLength };
}

function parseJson(bytes: Uint8Array, limits: CugcLimits, path: string, maximumBytes: number): unknown {
  if (bytes.byteLength > maximumBytes) {
    fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON entry ${path} exceeds its byte quota.`, path);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    fail("CUGC_JSON_INVALID", `JSON entry ${path} is not valid UTF-8.`, path, error);
  }
  scanJson(text, limits, path);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    fail("CUGC_JSON_INVALID", `JSON entry ${path} is malformed.`, path, error);
  }
}

interface PassiveImageInfo {
  readonly width: number;
  readonly height: number;
  readonly animated: boolean;
}

const ACTIVE_OPTIONAL_EXTENSION = /\.(?:svgz?|xhtml|html?|mjs|cjs|js|wasm)(?:\.|$)/i;
const PASSIVE_IMAGE_EXTENSION = /\.(?:png|jpe?g|webp)$/i;

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

function inspectPng(bytes: Uint8Array): PassiveImageInfo | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.byteLength < 33 || signature.some((part, index) => bytes[index] !== part)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let animated = false;
  let chunks = 0;
  while (at < bytes.byteLength) {
    if (chunks >= 65_536) return null;
    if (at + 12 > bytes.byteLength) return null;
    const size = view.getUint32(at, false);
    const type = ascii(bytes, at + 4, 4);
    const end = at + 12 + size;
    if (!Number.isSafeInteger(end) || end > bytes.byteLength) return null;
    if (chunks === 0) {
      if (type !== "IHDR" || size !== 13) return null;
      width = view.getUint32(at + 8, false);
      height = view.getUint32(at + 12, false);
      if (width === 0 || height === 0) return null;
    }
    if (type === "acTL") animated = true;
    chunks += 1;
    at = end;
    if (type === "IEND") return size === 0 && at === bytes.byteLength
      ? { width, height, animated }
      : null;
  }
  return null;
}

function inspectJpeg(bytes: Uint8Array): PassiveImageInfo | null {
  if (bytes.byteLength < 4
    || bytes[0] !== 0xff || bytes[1] !== 0xd8
    || bytes[bytes.byteLength - 2] !== 0xff || bytes[bytes.byteLength - 1] !== 0xd9) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 2;
  let segments = 0;
  while (at < bytes.byteLength) {
    if (segments >= 65_536) return null;
    segments += 1;
    while (at < bytes.byteLength && bytes[at] === 0xff) at += 1;
    if (at >= bytes.byteLength) return null;
    const marker = bytes[at++];
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (at + 2 > bytes.byteLength) return null;
    const size = view.getUint16(at, false);
    if (size < 2 || at + size > bytes.byteLength) return null;
    const isStartOfFrame = (marker >= 0xc0 && marker <= 0xcf)
      && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isStartOfFrame) {
      if (size < 7) return null;
      const height = view.getUint16(at + 3, false);
      const width = view.getUint16(at + 5, false);
      return width === 0 || height === 0 ? null : { width, height, animated: false };
    }
    at += size;
  }
  return null;
}

function inspectWebp(bytes: Uint8Array): PassiveImageInfo | null {
  if (bytes.byteLength < 20 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) + 8 !== bytes.byteLength) return null;
  let at = 12;
  let first = true;
  let width = 0;
  let height = 0;
  let animated = false;
  let chunks = 0;
  while (at < bytes.byteLength) {
    if (chunks >= 65_536) return null;
    chunks += 1;
    if (at + 8 > bytes.byteLength) return null;
    const type = ascii(bytes, at, 4);
    const size = view.getUint32(at + 4, true);
    const offset = at + 8;
    const end = offset + size;
    const paddedEnd = end + (size & 1);
    if (!Number.isSafeInteger(paddedEnd) || paddedEnd > bytes.byteLength) return null;
    if (type === "ANIM" || type === "ANMF") animated = true;
    if (first) {
      first = false;
      if (type === "VP8X") {
        if (size !== 10 || (bytes[offset] & 0xc1) !== 0
          || bytes[offset + 1] !== 0 || bytes[offset + 2] !== 0 || bytes[offset + 3] !== 0) return null;
        width = 1 + bytes[offset + 4] + (bytes[offset + 5] << 8) + (bytes[offset + 6] << 16);
        height = 1 + bytes[offset + 7] + (bytes[offset + 8] << 8) + (bytes[offset + 9] << 16);
        animated ||= (bytes[offset] & 0x02) !== 0;
      } else if (type === "VP8 ") {
        if (size < 10 || bytes[offset + 3] !== 0x9d || bytes[offset + 4] !== 0x01 || bytes[offset + 5] !== 0x2a) return null;
        width = view.getUint16(offset + 6, true) & 0x3fff;
        height = view.getUint16(offset + 8, true) & 0x3fff;
      } else if (type === "VP8L") {
        if (size < 5 || bytes[offset] !== 0x2f || (bytes[offset + 4] & 0xf0) !== 0) return null;
        width = 1 + bytes[offset + 1] + ((bytes[offset + 2] & 0x3f) << 8);
        height = 1 + (bytes[offset + 2] >> 6) + (bytes[offset + 3] << 2) + ((bytes[offset + 4] & 0x0f) << 10);
      } else {
        return null;
      }
    }
    at = paddedEnd;
  }
  return at === bytes.byteLength && width > 0 && height > 0 ? { width, height, animated } : null;
}

function validateOptionalDescriptor(path: string, byteLength: number, limits: CugcLimits): void {
  if (ACTIVE_OPTIONAL_EXTENSION.test(path)) {
    fail("CUGC_ACTIVE_CONTENT", `Active optional CUGC content is forbidden: ${path}.`, path);
  }
  const isImage = PASSIVE_IMAGE_EXTENSION.test(path);
  if (path.startsWith("assets/") && !isImage) {
    fail("CUGC_OPTIONAL_ENTRY_UNSUPPORTED", `CUGC asset MIME is not on the passive raster whitelist: ${path}.`, path);
  }
  if (!isImage && !/\.(?:json|txt)$/i.test(path)) {
    fail("CUGC_OPTIONAL_ENTRY_UNSUPPORTED", `CUGC metadata MIME is not on the passive whitelist: ${path}.`, path);
  }
  const maximum = isImage ? limits.maxOptionalEntryBytes : limits.maxMetadataEntryBytes;
  if (byteLength > maximum) {
    fail("CUGC_ENTRY_TOO_LARGE", `Optional CUGC entry ${path} exceeds its byte quota.`, path);
  }
}

/** Enforce the V1 passive optional-entry whitelist by path, signature and decoded dimensions. */
function validateOptionalEntry(path: string, bytes: Uint8Array, limits: CugcLimits): void {
  validateOptionalDescriptor(path, bytes.byteLength, limits);

  const imageExtension = PASSIVE_IMAGE_EXTENSION.exec(path)?.[0].toLowerCase();
  if (imageExtension) {
    const info = imageExtension === ".png"
      ? inspectPng(bytes)
      : imageExtension === ".webp"
        ? inspectWebp(bytes)
        : inspectJpeg(bytes);
    if (!info || info.animated) {
      fail("CUGC_OPTIONAL_ENTRY_UNSUPPORTED", `Optional image ${path} is malformed, animated, or does not match its MIME extension.`, path);
    }
    if (info.width > limits.maxImageDimension
      || info.height > limits.maxImageDimension
      || info.width * info.height > limits.maxImagePixels) {
      fail("CUGC_IMAGE_QUOTA_EXCEEDED", `Optional image ${path} exceeds decoded pixel quotas.`, path);
    }
    return;
  }

  if (/\.json$/i.test(path)) {
    parseJson(bytes, limits, path, limits.maxMetadataEntryBytes);
    return;
  }
  if (/\.txt$/i.test(path)) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      fail("CUGC_OPTIONAL_ENTRY_UNSUPPORTED", `CUGC text metadata ${path} is not valid UTF-8.`, path, error);
    }
    return;
  }
  fail("CUGC_OPTIONAL_ENTRY_UNSUPPORTED", `CUGC metadata MIME is not on the passive whitelist: ${path}.`, path);
}

function canonicalJson(value: unknown, limits: CugcLimits, path: string): Uint8Array<ArrayBuffer> {
  let keys = 0;
  const render = (current: unknown, depth: number): string => {
    if (depth > limits.maxJsonDepth) {
      fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON nesting quota exceeded in ${path}.`, path);
    }
    if (current === null || typeof current === "boolean") return JSON.stringify(current);
    if (typeof current === "number") {
      if (!Number.isFinite(current)) fail("CUGC_JSON_INVALID", `Non-finite number in ${path}.`, path);
      return JSON.stringify(current);
    }
    if (typeof current === "string") {
      if (current.length > limits.maxJsonStringLength) {
        fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON string is too long in ${path}.`, path);
      }
      return JSON.stringify(current);
    }
    if (Array.isArray(current)) return `[${current.map((item) => render(item, depth + 1)).join(",")}]`;
    if (isRecord(current) && (Object.getPrototypeOf(current) === Object.prototype || Object.getPrototypeOf(current) === null)) {
      const fields: string[] = [];
      for (const key of Object.keys(current).sort()) {
        keys += 1;
        if (keys > limits.maxJsonKeys) {
          fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON key quota exceeded in ${path}.`, path);
        }
        if (key.length > limits.maxJsonStringLength) {
          fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON key is too long in ${path}.`, path);
        }
        const child = current[key];
        if (child === undefined || typeof child === "bigint" || typeof child === "function" || typeof child === "symbol") {
          fail("CUGC_JSON_INVALID", `Non-JSON value at ${path}/${key}.`, path);
        }
        fields.push(`${JSON.stringify(key)}:${render(child, depth + 1)}`);
      }
      return `{${fields.join(",")}}`;
    }
    return fail("CUGC_JSON_INVALID", `Non-JSON value in ${path}.`, path);
  };
  const bytes = strToU8(`${render(value, 1)}\n`);
  if (bytes.byteLength > limits.maxJsonEntryBytes && path !== "manifest.json") {
    fail("CUGC_JSON_LIMIT_EXCEEDED", `JSON entry ${path} exceeds its byte quota.`, path);
  }
  if (path === "manifest.json" && bytes.byteLength > limits.maxManifestBytes) {
    fail("CUGC_JSON_LIMIT_EXCEEDED", "CUGC manifest exceeds its byte quota.", path);
  }
  return bytes;
}

interface CentralEntry {
  readonly path: string;
  readonly compressedSize: number;
  readonly expandedSize: number;
}

const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP32_SENTINEL = 0xffff_ffff;

function zipView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function zipU16(view: DataView, offset: number): number {
  if (offset < 0 || offset + 2 > view.byteLength) fail("CUGC_ZIP_INVALID", "Truncated ZIP structure.");
  return view.getUint16(offset, true);
}

function zipU32(view: DataView, offset: number): number {
  if (offset < 0 || offset + 4 > view.byteLength) fail("CUGC_ZIP_INVALID", "Truncated ZIP structure.");
  return view.getUint32(offset, true);
}

function findEocd(view: DataView): number {
  const first = Math.max(0, view.byteLength - 65_557);
  for (let offset = view.byteLength - 22; offset >= first; offset -= 1) {
    if (zipU32(view, offset) !== ZIP_EOCD_SIGNATURE) continue;
    const commentLength = zipU16(view, offset + 20);
    if (offset + 22 + commentLength === view.byteLength) return offset;
  }
  return fail("CUGC_NOT_ZIP", "CUGC input has no valid ZIP end record.");
}

// 中文：在解压前扫描中央目录并施加条目数/大小/压缩比配额。
/** Scan and quota-check the central directory before allocating expanded data. */
export function inspectCugcArchive(
  input: Uint8Array,
  limitOverrides?: Partial<CugcLimits>,
): readonly CentralEntry[] {
  const limits = limitsWith(limitOverrides);
  if (input.byteLength > limits.maxInputBytes) {
    fail("CUGC_INPUT_TOO_LARGE", "CUGC input exceeds the compressed byte quota.");
  }
  if (input.byteLength < 22) fail("CUGC_NOT_ZIP", "CUGC input is not a ZIP container.");
  const view = zipView(input);
  const eocd = findEocd(view);
  const disk = zipU16(view, eocd + 4);
  const centralDisk = zipU16(view, eocd + 6);
  const diskEntries = zipU16(view, eocd + 8);
  const entryCount = zipU16(view, eocd + 10);
  const centralSize = zipU32(view, eocd + 12);
  const centralOffset = zipU32(view, eocd + 16);
  if (disk !== 0 || centralDisk !== 0 || diskEntries !== entryCount) {
    fail("CUGC_ZIP_UNSUPPORTED", "Multi-volume ZIP containers are unsupported.");
  }
  if (entryCount === 0xffff || centralSize === ZIP32_SENTINEL || centralOffset === ZIP32_SENTINEL) {
    fail("CUGC_ZIP_UNSUPPORTED", "ZIP64 CUGC containers are unsupported by containerVersion 1.");
  }
  if (entryCount > limits.maxEntries) fail("CUGC_TOO_MANY_ENTRIES", "CUGC entry quota exceeded.");
  if (
    !Number.isSafeInteger(centralOffset + centralSize)
    || centralOffset + centralSize !== eocd
  ) {
    fail("CUGC_ZIP_INVALID", "ZIP central directory bounds are inconsistent.");
  }

  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const seen = new Map<string, string>();
  const entries: CentralEntry[] = [];
  let totalExpanded = 0;
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (zipU32(view, cursor) !== ZIP_CENTRAL_SIGNATURE) {
      fail("CUGC_ZIP_INVALID", `Invalid ZIP central entry ${index + 1}.`);
    }
    const flags = zipU16(view, cursor + 8);
    const compression = zipU16(view, cursor + 10);
    const compressedSize = zipU32(view, cursor + 20);
    const expandedSize = zipU32(view, cursor + 24);
    const nameLength = zipU16(view, cursor + 28);
    const extraLength = zipU16(view, cursor + 30);
    const commentLength = zipU16(view, cursor + 32);
    const localOffset = zipU32(view, cursor + 42);
    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > centralOffset + centralSize || compressedSize === ZIP32_SENTINEL || expandedSize === ZIP32_SENTINEL) {
      fail("CUGC_ZIP_UNSUPPORTED", "ZIP64 or truncated entries are unsupported.");
    }
    if ((flags & 0x0001) !== 0 || (compression !== 0 && compression !== 8)) {
      fail("CUGC_ZIP_UNSUPPORTED", "Encrypted or non-DEFLATE ZIP entries are unsupported.");
    }
    const rawName = input.subarray(cursor + 46, cursor + 46 + nameLength);
    let path: string;
    try {
      if ((flags & 0x0800) !== 0) {
        path = utf8.decode(rawName);
      } else {
        if (rawName.some((byte) => byte > 0x7f)) {
          fail("CUGC_PATH_INVALID", "Non-ASCII ZIP names must carry the UTF-8 flag.");
        }
        path = strFromU8(rawName, true);
      }
    } catch (error) {
      if (error instanceof CugcFormatError) throw error;
      fail("CUGC_PATH_INVALID", "ZIP entry path is not valid UTF-8.", undefined, error);
    }
    validateCugcPath(path, limits.maxPathBytes);
    assertNoPathCollision(path, seen);

    if (expandedSize > limits.maxEntryBytes) {
      fail("CUGC_ENTRY_TOO_LARGE", `CUGC entry ${path} exceeds its byte quota.`, path);
    }
    if (expandedSize > 0 && (compressedSize === 0 || expandedSize / compressedSize > limits.maxCompressionRatio)) {
      fail("CUGC_COMPRESSION_RATIO_EXCEEDED", `CUGC entry ${path} exceeds its compression-ratio quota.`, path);
    }
    totalExpanded += expandedSize;
    if (!Number.isSafeInteger(totalExpanded) || totalExpanded > limits.maxExpandedBytes) {
      fail("CUGC_EXPANDED_TOO_LARGE", "CUGC cumulative expanded byte quota exceeded.");
    }

    if (localOffset + 30 > centralOffset || zipU32(view, localOffset) !== ZIP_LOCAL_SIGNATURE) {
      fail("CUGC_ZIP_INVALID", `Missing local ZIP header for ${path}.`, path);
    }
    const localFlags = zipU16(view, localOffset + 6);
    const localCompression = zipU16(view, localOffset + 8);
    const localNameLength = zipU16(view, localOffset + 26);
    const localExtraLength = zipU16(view, localOffset + 28);
    const localNameStart = localOffset + 30;
    const localDataStart = localNameStart + localNameLength + localExtraLength;
    if (localDataStart + compressedSize > centralOffset) {
      fail("CUGC_ZIP_INVALID", `ZIP entry data for ${path} crosses the central directory.`, path);
    }
    const localName = input.subarray(localNameStart, localNameStart + localNameLength);
    if (
      localFlags !== flags
      || localCompression !== compression
      || localName.length !== rawName.length
      || localName.some((byte, nameIndex) => byte !== rawName[nameIndex])
    ) {
      fail("CUGC_ZIP_INVALID", `Local and central ZIP headers disagree for ${path}.`, path);
    }
    entries.push({ path, compressedSize, expandedSize });
    cursor = next;
  }
  if (cursor !== centralOffset + centralSize) {
    fail("CUGC_ZIP_INVALID", "ZIP central directory size is inconsistent.");
  }
  return Object.freeze(entries);
}

function extractSelected(
  input: Uint8Array,
  expected: ReadonlyMap<string, CentralEntry>,
  limits: CugcLimits,
): Map<string, Uint8Array<ArrayBuffer>> {
  let output: Record<string, Uint8Array>;
  try {
    output = unzipSync(input, { filter: (entry) => expected.has(entry.name) });
  } catch (error) {
    fail("CUGC_ZIP_INVALID", "CUGC ZIP decompression failed.", undefined, error);
  }
  const extracted = new Map<string, Uint8Array<ArrayBuffer>>();
  let actualTotal = 0;
  for (const [path, value] of Object.entries(output)) {
    const descriptor = expected.get(path);
    if (!descriptor) fail("CUGC_ENTRY_UNDECLARED", `ZIP produced undeclared entry ${path}.`, path);
    const bytes = copiedBytes(value);
    if (bytes.byteLength !== descriptor.expandedSize) {
      fail("CUGC_ENTRY_LENGTH_MISMATCH", `Expanded length mismatch for ${path}.`, path);
    }
    actualTotal += bytes.byteLength;
    if (actualTotal > limits.maxExpandedBytes) {
      fail("CUGC_EXPANDED_TOO_LARGE", "Actual expanded byte quota exceeded.");
    }
    extracted.set(path, bytes);
  }
  for (const path of expected.keys()) {
    if (!extracted.has(path)) fail("CUGC_ENTRY_MISSING", `ZIP did not produce ${path}.`, path);
  }
  return extracted;
}

interface SemanticVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

function parseSchemaVersion(value: unknown): SemanticVersion {
  if (typeof value !== "string") fail("CUGC_SCHEMA_VERSION_INVALID", "CUGC schemaVersion must be SemVer.");
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(value);
  if (!match) fail("CUGC_SCHEMA_VERSION_INVALID", `Invalid CUGC schemaVersion: ${value}.`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (![major, minor, patch].every(Number.isSafeInteger)) {
    fail("CUGC_SCHEMA_VERSION_INVALID", `Unsafe CUGC schemaVersion: ${value}.`);
  }
  return { major, minor, patch };
}

function parseCreatedBy(value: unknown): CugcCreatedBy {
  if (!isRecord(value)
    || !validShortString(value.app)
    || !validShortString(value.packageVersion)
    || !validShortString(value.commit)) {
    fail("CUGC_MANIFEST_INVALID", "CUGC createdBy metadata is malformed.", "manifest.json");
  }
  return Object.freeze({ app: value.app, packageVersion: value.packageVersion, commit: value.commit });
}

function parseNativeDescriptor(value: unknown): NativeBaselineDescriptor {
  if (!isRecord(value)) fail("CUGC_NATIVE_BASE_INVALID", "CUGC nativeBase descriptor is missing.");
  try {
    const descriptor = value as unknown as NativeBaselineDescriptor;
    assertNativeBaselineDescriptor(descriptor);
    return Object.freeze({ ...descriptor });
  } catch (error) {
    fail("CUGC_NATIVE_BASE_INVALID", "CUGC nativeBase descriptor is invalid.", "native/base.data", error);
  }
}

function parseEntryDescriptor(value: unknown, limits: CugcLimits): CugcEntryDescriptor {
  if (!isRecord(value)
    || typeof value.path !== "string"
    || !["project", "actors", "prefabs", "native", "asset", "meta"].includes(String(value.kind))
    || !nonNegativeInteger(value.bytes)
    || !validDigest(value.sha256)) {
    fail("CUGC_MANIFEST_INVALID", "Malformed CUGC entry descriptor.", "manifest.json");
  }
  const path = validateCugcPath(value.path, limits.maxPathBytes);
  if (!allowedPayloadPath(path) || kindForPath(path) !== value.kind) {
    fail("CUGC_MANIFEST_INVALID", `CUGC entry kind/path mismatch for ${path}.`, path);
  }
  if (value.bytes > limits.maxEntryBytes) fail("CUGC_ENTRY_TOO_LARGE", `Entry ${path} exceeds quota.`, path);
  if (value.kind === "asset" || value.kind === "meta") {
    validateOptionalDescriptor(path, value.bytes, limits);
  }
  if (value.kind === "actors") {
    if (!nonNegativeInteger(value.actorCount)) {
      fail("CUGC_MANIFEST_INVALID", `Actor count is missing for ${path}.`, path);
    }
  } else if (value.actorCount !== undefined) {
    fail("CUGC_MANIFEST_INVALID", `Unexpected actor count on ${path}.`, path);
  }
  return Object.freeze({
    path,
    kind: value.kind as CugcEntryKind,
    bytes: value.bytes,
    sha256: value.sha256,
    ...(value.kind === "actors" ? { actorCount: value.actorCount as number } : {}),
  });
}

interface ParsedManifest {
  readonly manifest: CugcManifest;
  readonly readOnlyReasons: CugcReadOnlyReason[];
}

export type CugcReadOnlyReason =
  | { readonly code: "CUGC_SCHEMA_HIGHER_MINOR"; readonly schemaVersion: string }
  | { readonly code: "CUGC_REQUIRED_FEATURE_UNKNOWN"; readonly features: readonly string[] };

function parseManifest(value: unknown, limits: CugcLimits, knownFeatures: ReadonlySet<string>): ParsedManifest {
  if (!isRecord(value)) fail("CUGC_MANIFEST_INVALID", "CUGC manifest root must be an object.", "manifest.json");
  if (value.format !== "cugc") fail("CUGC_FORMAT_UNSUPPORTED", "Container format is not cugc.");
  if (!nonNegativeInteger(value.containerVersion) || value.containerVersion !== CUGC_CONTAINER_VERSION) {
    fail(
      "CUGC_CONTAINER_VERSION_UNSUPPORTED",
      `Unsupported CUGC containerVersion: ${String(value.containerVersion)}.`,
    );
  }
  const incoming = parseSchemaVersion(value.schemaVersion);
  const current = parseSchemaVersion(CUGC_SCHEMA_VERSION);
  if (incoming.major > current.major) {
    fail("CUGC_SCHEMA_FUTURE_MAJOR", `Future CUGC schema major ${incoming.major} is unsafe to parse.`);
  }
  if (incoming.major < current.major && value.schemaVersion !== LEGACY_CUGC_SCHEMA_VERSION) {
    fail("CUGC_SCHEMA_UNSUPPORTED", `CUGC schema major ${incoming.major} requires an explicit migration.`);
  }
  if (!validUuid(value.projectId) || !validUuid(value.commitId) || !nonNegativeInteger(value.persistedRevision)) {
    fail("CUGC_MANIFEST_INVALID", "CUGC project/commit identity or persistedRevision is malformed.");
  }
  if (!Array.isArray(value.requiredFeatures)
    || value.requiredFeatures.some((feature) => !validShortString(feature, 128) || !/^[a-z0-9][a-z0-9.-]*$/.test(feature as string))) {
    fail("CUGC_MANIFEST_INVALID", "CUGC requiredFeatures is malformed.");
  }
  const requiredFeatures = value.requiredFeatures as string[];
  if (new Set(requiredFeatures).size !== requiredFeatures.length) {
    fail("CUGC_MANIFEST_INVALID", "CUGC requiredFeatures contains duplicates.");
  }
  if (!Array.isArray(value.entries) || value.entries.length === 0 || value.entries.length > limits.maxEntries - 1) {
    fail("CUGC_MANIFEST_INVALID", "CUGC entry index is empty or exceeds quota.");
  }
  const seen = new Map<string, string>();
  const entries = value.entries.map((entry) => {
    const parsed = parseEntryDescriptor(entry, limits);
    assertNoPathCollision(parsed.path, seen);
    return parsed;
  });
  const nativeBase = parseNativeDescriptor(value.nativeBase);
  const createdBy = parseCreatedBy(value.createdBy);
  const readOnlyReasons: CugcReadOnlyReason[] = [];
  if (incoming.minor > current.minor || (incoming.minor === current.minor && incoming.patch > current.patch)) {
    readOnlyReasons.push({ code: "CUGC_SCHEMA_HIGHER_MINOR", schemaVersion: value.schemaVersion as string });
  }
  const unknownFeatures = requiredFeatures.filter((feature) => !knownFeatures.has(feature)).sort();
  if (unknownFeatures.length > 0) {
    readOnlyReasons.push({
      code: "CUGC_REQUIRED_FEATURE_UNKNOWN",
      features: Object.freeze(unknownFeatures),
    });
  }
  const manifest: CugcManifest = Object.freeze({
    format: "cugc",
    containerVersion: value.containerVersion,
    schemaVersion: value.schemaVersion as string,
    projectId: value.projectId,
    persistedRevision: value.persistedRevision,
    commitId: value.commitId,
    createdBy,
    nativeBase,
    requiredFeatures: Object.freeze([...requiredFeatures]),
    entries: Object.freeze(entries),
  });
  return { manifest, readOnlyReasons };
}

export interface EncodeCugcOptions {
  readonly limits?: Partial<CugcLimits>;
}

function assertPayloadIdentity(payload: CugcProjectPayload): void {
  if (!validUuid(payload.projectId) || !validUuid(payload.commitId) || !nonNegativeInteger(payload.persistedRevision)) {
    fail("CUGC_MANIFEST_INVALID", "CUGC payload identity or revision is malformed.");
  }
  parseCreatedBy(payload.createdBy);
}

// 中文：确定性地生成 ZIP 条目并封入 .data 加密信封。
/** Deterministically encode CUGC ZIP content, then seal it in a `.data` envelope. */
export async function encodeCugc(
  payload: CugcProjectPayload,
  options: EncodeCugcOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (canUseCugcWorker()) {
    const wire = wirePayload(payload);
    const reply = await cugcWorker.request(
      { type: "encode", payload: wire, options },
      [wire.nativeBaseline.bytes.buffer as ArrayBuffer],
    );
    if (reply.type !== "encoded") throw new Error("Unexpected CUGC encode response.");
    return reply.result;
  }
  const limits = limitsWith(options.limits);
  assertPayloadIdentity(payload);
  if (!(payload.nativeBaseline instanceof OpaqueNativeBaseline)) {
    fail("CUGC_NATIVE_BASE_INVALID", "CUGC payload requires an opaque NativeBaseline.");
  }
  assertNativeBaselineDescriptor(payload.nativeBaseline.descriptor);
  const requiredFeatures = [...(payload.requiredFeatures ?? CUGC_BASE_REQUIRED_FEATURES)].sort();
  if (requiredFeatures.some((feature) => !validShortString(feature, 128) || !/^[a-z0-9][a-z0-9.-]*$/.test(feature))) {
    fail("CUGC_MANIFEST_INVALID", "CUGC requiredFeatures is malformed.");
  }
  if (new Set(requiredFeatures).size !== requiredFeatures.length) {
    fail("CUGC_MANIFEST_INVALID", "CUGC requiredFeatures contains duplicates.");
  }
  if (payload.actorChunks.length > limits.maxActorChunks) {
    fail("CUGC_ACTOR_QUOTA_EXCEEDED", "CUGC actor chunk quota exceeded.");
  }
  let actorCount = 0;
  for (const chunk of payload.actorChunks) {
    if (!nonNegativeInteger(chunk.actorCount)) fail("CUGC_MANIFEST_INVALID", "Invalid actor chunk count.");
    actorCount += chunk.actorCount;
    if (!Number.isSafeInteger(actorCount) || actorCount > limits.maxActors) {
      fail("CUGC_ACTOR_QUOTA_EXCEEDED", "CUGC actor quota exceeded.");
    }
  }

  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  files.set("project/project.json", canonicalJson(payload.project, limits, "project/project.json"));
  const actorChunks = payload.actorChunks.length === 0
    ? [{ actorCount: 0, bytes: new Uint8Array() }]
    : payload.actorChunks;
  actorChunks.forEach((chunk, index) => {
    const path = `actors/chunk-${index.toString().padStart(6, "0")}.bin`;
    files.set(path, copiedBytes(chunk.bytes));
  });
  if (payload.prefabDefinitions !== undefined) {
    files.set(
      "prefabs/definitions.json",
      canonicalJson(payload.prefabDefinitions, limits, "prefabs/definitions.json"),
    );
  }
  const nativeBytes = payload.nativeBaseline.copyBytes();
  files.set("native/base.data", nativeBytes);
  if (nativeBytes.byteLength !== payload.nativeBaseline.descriptor.byteLength
    || await sha256Hex(nativeBytes.buffer) !== payload.nativeBaseline.descriptor.sha256) {
    fail("CUGC_NATIVE_BASE_INVALID", "Opaque NativeBaseline bytes no longer match their descriptor.");
  }
  for (const optional of payload.optionalEntries ?? []) {
    const path = validateCugcPath(optional.path, limits.maxPathBytes);
    if (!(path.startsWith("assets/") || path.startsWith("meta/"))) {
      fail("CUGC_PATH_INVALID", `Optional CUGC entry is outside assets/meta: ${path}.`, path);
    }
    if (!ArrayBuffer.isView(optional.bytes)
      || Object.prototype.toString.call(optional.bytes) !== "[object Uint8Array]") {
      fail("CUGC_OPTIONAL_ENTRY_UNSUPPORTED", `Optional CUGC entry ${path} has no byte payload.`, path);
    }
    validateOptionalEntry(path, optional.bytes, limits);
    if (files.has(path)) fail("CUGC_PATH_DUPLICATE", `Duplicate CUGC payload path: ${path}.`, path);
    files.set(path, copiedBytes(optional.bytes));
  }
  if (files.size + 1 > limits.maxEntries) fail("CUGC_TOO_MANY_ENTRIES", "CUGC entry quota exceeded.");
  const seen = new Map<string, string>();
  let expandedTotal = 0;
  for (const [path, bytes] of files) {
    validateCugcPath(path, limits.maxPathBytes);
    assertNoPathCollision(path, seen);
    if (bytes.byteLength > limits.maxEntryBytes) {
      fail("CUGC_ENTRY_TOO_LARGE", `CUGC entry ${path} exceeds its byte quota.`, path);
    }
    expandedTotal += bytes.byteLength;
    if (!Number.isSafeInteger(expandedTotal) || expandedTotal > limits.maxExpandedBytes) {
      fail("CUGC_EXPANDED_TOO_LARGE", "CUGC expanded byte quota exceeded.");
    }
  }

  const entryDescriptors: CugcEntryDescriptor[] = [];
  const sortedPaths = [...files.keys()].sort();
  for (const path of sortedPaths) {
    const bytes = files.get(path)!;
    const kind = kindForPath(path);
    const actorIndex = kind === "actors" ? Number(/^actors\/chunk-([0-9]{6})\.bin$/.exec(path)![1]) : -1;
    entryDescriptors.push(Object.freeze({
      path,
      kind,
      bytes: bytes.byteLength,
      sha256: await sha256Hex(bytes.buffer),
      ...(kind === "actors" ? { actorCount: actorChunks[actorIndex].actorCount } : {}),
    }));
  }
  const manifest: CugcManifest = {
    format: "cugc",
    containerVersion: CUGC_CONTAINER_VERSION,
    schemaVersion: CUGC_SCHEMA_VERSION,
    projectId: payload.projectId,
    persistedRevision: payload.persistedRevision,
    commitId: payload.commitId,
    createdBy: parseCreatedBy(payload.createdBy),
    nativeBase: payload.nativeBaseline.descriptor,
    requiredFeatures,
    entries: entryDescriptors,
  };
  const manifestBytes = canonicalJson(manifest, limits, "manifest.json");
  expandedTotal += manifestBytes.byteLength;
  if (expandedTotal > limits.maxExpandedBytes) fail("CUGC_EXPANDED_TOO_LARGE", "CUGC expanded byte quota exceeded.");

  const zippable: Zippable = {};
  for (const [path, bytes] of [
    ["manifest.json", manifestBytes] as const,
    ...sortedPaths.map((path) => [path, files.get(path)!] as const),
  ]) {
    zippable[path] = bytes;
  }
  let encodedZip: Uint8Array<ArrayBuffer>;
  try {
    encodedZip = zipSync(zippable, {
      level: 6,
      mtime: new Date(Date.UTC(1980, 0, 1, 0, 0, 0)),
      os: 0,
    });
  } catch (error) {
    fail("CUGC_ZIP_INVALID", "Failed to encode CUGC ZIP.", undefined, error);
  }
  if (encryptedContainerByteLength(encodedZip.byteLength) > limits.maxInputBytes) {
    fail("CUGC_INPUT_TOO_LARGE", "Encoded CUGC exceeds the compressed byte quota.");
  }
  try {
    return await sealEncryptedContainer("cugc", encodedZip);
  } catch (error) {
    fail("CUGC_ENVELOPE_INVALID", "Failed to encrypt the CUGC outer envelope.", undefined, error);
  }
}

export interface DecodeCugcOptions {
  readonly limits?: Partial<CugcLimits>;
  readonly knownRequiredFeatures?: ReadonlySet<string>;
  /** When supplied, completes NativeBaseline parser/build-profile validation. */
  readonly nativeParser?: NativeBaselineParser;
  readonly nativeProfileRegistry?: NativeCompatibilityProfileRegistry;
  readonly projectSettings?: ProjectSettingsOverlay;
}

export interface DecodedCugcProject {
  readonly manifest: CugcManifest;
  readonly access: "editable" | "read-only";
  readonly readOnlyReasons: readonly CugcReadOnlyReason[];
  readonly payload: CugcProjectPayload;
}

// 中文：返回项目载荷前先完整校验声明的容器、清单与条目。
/** Validate the entire declared container before returning any project payload. */
export async function decodeCugc(
  input: Uint8Array,
  options: DecodeCugcOptions = {},
): Promise<DecodedCugcProject> {
  if (canUseCugcWorker()) {
    const bytes = Uint8Array.from(input);
    const reply = await cugcWorker.request({
      type: "decode",
      bytes,
      options: { limits: options.limits, knownRequiredFeatures: options.knownRequiredFeatures },
    }, [bytes.buffer]);
    if (reply.type !== "decoded") throw new Error("Unexpected CUGC decode response.");
    const result = ownedDecoded(reply.result);
    if (options.nativeParser) {
      try {
        await validateNativeBaseline(result.payload.nativeBaseline, {
          parser: options.nativeParser,
          registry: options.nativeProfileRegistry ?? DEFAULT_NATIVE_PROFILE_REGISTRY,
          projectSettings: options.projectSettings,
        });
      } catch (error) {
        fail("CUGC_NATIVE_BASE_INVALID", "NativeBaseline validation failed.", "native/base.data", error);
      }
    }
    return result;
  }
  const limits = limitsWith(options.limits);
  if (input.byteLength > limits.maxInputBytes) {
    fail("CUGC_INPUT_TOO_LARGE", "CUGC input exceeds the physical file byte quota.");
  }
  let zipBytes: Uint8Array<ArrayBuffer>;
  try {
    zipBytes = (await openEncryptedContainer("cugc", input)).archive;
  } catch (error) {
    fail("CUGC_ENVELOPE_INVALID", "CUGC outer .data envelope validation failed.", undefined, error);
  }
  const archive = inspectCugcArchive(zipBytes, limits);
  const central = new Map(archive.map((entry) => [entry.path, entry]));
  const manifestCentral = central.get("manifest.json");
  if (!manifestCentral) fail("CUGC_ENTRY_MISSING", "CUGC manifest.json is missing.", "manifest.json");
  if (manifestCentral.expandedSize > limits.maxManifestBytes) {
    fail("CUGC_JSON_LIMIT_EXCEEDED", "CUGC manifest exceeds its byte quota.", "manifest.json");
  }
  const manifestOnly = extractSelected(zipBytes, new Map([["manifest.json", manifestCentral]]), limits);
  const parsed = parseManifest(
    parseJson(manifestOnly.get("manifest.json")!, limits, "manifest.json", limits.maxManifestBytes),
    limits,
    options.knownRequiredFeatures ?? new Set(CUGC_KNOWN_REQUIRED_FEATURES),
  );
  const descriptors = new Map(parsed.manifest.entries.map((entry) => [entry.path, entry]));
  if (central.size !== descriptors.size + 1) {
    fail("CUGC_ENTRY_UNDECLARED", "CUGC ZIP contains entries outside the manifest whitelist.");
  }
  for (const [path, entry] of central) {
    if (path === "manifest.json") continue;
    const descriptor = descriptors.get(path);
    if (!descriptor) fail("CUGC_ENTRY_UNDECLARED", `CUGC entry ${path} is not declared.`, path);
    if (descriptor.bytes !== entry.expandedSize) {
      fail("CUGC_ENTRY_LENGTH_MISMATCH", `Manifest length disagrees for ${path}.`, path);
    }
  }
  for (const descriptor of descriptors.values()) {
    if (!central.has(descriptor.path)) {
      fail("CUGC_ENTRY_MISSING", `Manifest entry ${descriptor.path} is missing.`, descriptor.path);
    }
  }
  const requiredCore = ["project/project.json", "native/base.data"];
  for (const path of requiredCore) {
    if (!descriptors.has(path)) fail("CUGC_ENTRY_MISSING", `Required CUGC entry ${path} is missing.`, path);
  }
  const actorDescriptors = [...descriptors.values()]
    .filter((entry) => entry.kind === "actors")
    .sort((left, right) => left.path.localeCompare(right.path));
  if (actorDescriptors.length === 0) {
    fail("CUGC_ENTRY_MISSING", "CUGC requires at least one Actor chunk.", "actors/");
  }
  if (actorDescriptors.length > limits.maxActorChunks) {
    fail("CUGC_ACTOR_QUOTA_EXCEEDED", "CUGC actor chunk quota exceeded.");
  }
  actorDescriptors.forEach((entry, index) => {
    const expected = `actors/chunk-${index.toString().padStart(6, "0")}.bin`;
    if (entry.path !== expected) {
      fail("CUGC_MANIFEST_INVALID", `Actor chunks must be contiguous; expected ${expected}.`, entry.path);
    }
  });
  const declaredActorCount = actorDescriptors.reduce((total, entry) => total + (entry.actorCount ?? 0), 0);
  if (!Number.isSafeInteger(declaredActorCount) || declaredActorCount > limits.maxActors) {
    fail("CUGC_ACTOR_QUOTA_EXCEEDED", "CUGC actor quota exceeded.");
  }

  const extracted = extractSelected(zipBytes, central, limits);
  for (const descriptor of descriptors.values()) {
    const bytes = extracted.get(descriptor.path)!;
    const digest = await sha256Hex(bytes.buffer);
    if (digest !== descriptor.sha256) {
      fail("CUGC_ENTRY_DIGEST_MISMATCH", `SHA-256 mismatch for ${descriptor.path}.`, descriptor.path);
    }
  }
  for (const descriptor of descriptors.values()) {
    if (descriptor.kind === "asset" || descriptor.kind === "meta") {
      validateOptionalEntry(descriptor.path, extracted.get(descriptor.path)!, limits);
    }
  }
  const nativeDescriptor = parsed.manifest.nativeBase;
  const nativeEntry = descriptors.get(nativeDescriptor.path);
  if (!nativeEntry
    || nativeEntry.kind !== "native"
    || nativeDescriptor.byteLength !== nativeEntry.bytes
    || nativeDescriptor.sha256 !== nativeEntry.sha256) {
    fail("CUGC_NATIVE_BASE_INVALID", "NativeBaseline descriptor and entry index disagree.", "native/base.data");
  }
  const baseline = new OpaqueNativeBaseline(nativeDescriptor, extracted.get("native/base.data")!);
  if (options.nativeParser) {
    try {
      await validateNativeBaseline(baseline, {
        parser: options.nativeParser,
        registry: options.nativeProfileRegistry ?? DEFAULT_NATIVE_PROFILE_REGISTRY,
        projectSettings: options.projectSettings,
      });
    } catch (error) {
      fail("CUGC_NATIVE_BASE_INVALID", "NativeBaseline validation failed.", "native/base.data", error);
    }
  }
  const project = parseJson(
    extracted.get("project/project.json")!,
    limits,
    "project/project.json",
    limits.maxJsonEntryBytes,
  );
  if (!isRecord(project)) fail("CUGC_JSON_INVALID", "CUGC project root must be an object.", "project/project.json");
  let prefabDefinitions: CugcJsonObject | undefined;
  const prefabBytes = extracted.get("prefabs/definitions.json");
  if (prefabBytes) {
    const prefabs = parseJson(prefabBytes, limits, "prefabs/definitions.json", limits.maxJsonEntryBytes);
    if (!isRecord(prefabs)) {
      fail("CUGC_JSON_INVALID", "CUGC prefab definitions root must be an object.", "prefabs/definitions.json");
    }
    prefabDefinitions = prefabs as CugcJsonObject;
  }
  const optionalEntries = [...descriptors.values()]
    .filter((entry) => entry.kind === "asset" || entry.kind === "meta")
    .sort((left, right) => left.path.localeCompare(right.path))
    .map((entry) => Object.freeze({ path: entry.path, bytes: copiedBytes(extracted.get(entry.path)!) }));
  const actorChunks = actorDescriptors.map((entry) => Object.freeze({
    actorCount: entry.actorCount!,
    bytes: copiedBytes(extracted.get(entry.path)!),
  }));
  const payload: CugcProjectPayload = Object.freeze({
    projectId: parsed.manifest.projectId,
    persistedRevision: parsed.manifest.persistedRevision,
    commitId: parsed.manifest.commitId,
    createdBy: parsed.manifest.createdBy,
    requiredFeatures: parsed.manifest.requiredFeatures,
    project: project as CugcJsonObject,
    actorChunks: Object.freeze(actorChunks),
    ...(prefabDefinitions === undefined ? {} : { prefabDefinitions }),
    nativeBaseline: baseline,
    optionalEntries: Object.freeze(optionalEntries),
  });
  const readOnlyReasons = Object.freeze(parsed.readOnlyReasons);
  return Object.freeze({
    manifest: parsed.manifest,
    access: readOnlyReasons.length === 0 ? "editable" : "read-only",
    readOnlyReasons,
    payload,
  });
}

export interface CugcCandidateIdentity {
  readonly projectId: string;
  readonly persistedRevision: number;
  readonly commitId: string;
}

const verifiedCandidates = new Map<string, CugcCandidateIdentity>();
const MAX_VERIFIED_CANDIDATES = 8;

// 中文：供 SaveCoordinator 使用的候选校验器，带小容量结果缓存。
/** Candidate-verifier adapter for SaveCoordinator. */
export async function verifyCugcCandidate(
  bytes: Uint8Array,
  options?: DecodeCugcOptions,
): Promise<CugcCandidateIdentity> {
  if (canUseCugcWorker() && !options?.nativeParser) {
    const input = Uint8Array.from(bytes);
    const reply = await cugcWorker.request({
      type: "verify",
      bytes: input,
      options: { limits: options?.limits, knownRequiredFeatures: options?.knownRequiredFeatures },
    }, [input.buffer]);
    if (reply.type !== "verified") throw new Error("Unexpected CUGC verification response.");
    return Object.freeze(reply.result);
  }
  const limits = limitsWith(options?.limits);
  if (bytes.byteLength > limits.maxInputBytes) {
    fail("CUGC_INPUT_TOO_LARGE", "CUGC input exceeds the physical file byte quota.");
  }
  // Own the bytes and policy before hashing: neither may change between a
  // content-addressed cache lookup and full archive validation.
  const input = Uint8Array.from(bytes);
  const knownRequiredFeatures = new Set(options?.knownRequiredFeatures ?? CUGC_KNOWN_REQUIRED_FEATURES);
  const decodeOptions = { ...options, limits, knownRequiredFeatures };
  const cacheKey = decodeOptions.nativeParser
    ? null
    : `${await sha256Hex(input.buffer)}:${JSON.stringify([limits, [...knownRequiredFeatures].sort()])}`;
  if (cacheKey !== null) {
    const cached = verifiedCandidates.get(cacheKey);
    if (cached) {
      verifiedCandidates.delete(cacheKey);
      verifiedCandidates.set(cacheKey, cached);
      return cached;
    }
  }
  const decoded = await decodeCugc(input, decodeOptions);
  if (decoded.access !== "editable") {
    fail("CUGC_SCHEMA_UNSUPPORTED", "A read-only CUGC cannot be used as a save candidate.");
  }
  const identity = Object.freeze({
    projectId: decoded.manifest.projectId,
    persistedRevision: decoded.manifest.persistedRevision,
    commitId: decoded.manifest.commitId,
  });
  if (cacheKey !== null) {
    verifiedCandidates.set(cacheKey, identity);
    if (verifiedCandidates.size > MAX_VERIFIED_CANDIDATES) {
      verifiedCandidates.delete(verifiedCandidates.keys().next().value!);
    }
  }
  return identity;
}
