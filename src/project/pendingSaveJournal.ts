// 中文：仅元数据的待保存日志，用于崩溃/重启后的保存协调恢复。
import { DEFAULT_CUGC_LIMITS } from "./cugc";
import type { PendingSaveRecord, SaveTargetKind, TargetFingerprint } from "./saveCoordinator";

export const PENDING_SAVE_JOURNAL_KEY = "map-engine.pending-saves.v1";
export const MAX_PENDING_SAVE_RECORDS = 32;
export const MAX_PENDING_SAVE_JOURNAL_BYTES = 64 * 1024;

const MAX_PROJECT_ID_LENGTH = 512;
const MAX_COMMIT_ID_LENGTH = 512;
const MAX_TARGET_IDENTITY_LENGTH = 4_096;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

export interface PendingSaveJournalStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface JournalEnvelope {
  readonly version: 1;
  readonly records: readonly PendingSaveRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function normalizedString(value: unknown, maximum: number): string | null {
  if (typeof value !== "string"
    || value.length === 0
    || value.length > maximum
    || value.includes("\0")
    || value !== value.normalize("NFC")) return null;
  return value;
}

function nonnegativeInteger(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum
    ? value as number
    : null;
}

function kind(value: unknown): SaveTargetKind | null {
  return value === "main" || value === "recovery" ? value : null;
}

function fingerprint(value: unknown): TargetFingerprint | null {
  if (!isRecord(value) || !exactKeys(value, [
    "identity",
    "byteLength",
    "lastModifiedHint",
    "sha256",
    "projectId",
    "persistedRevision",
    "commitId",
  ])) return null;
  const identity = normalizedString(value.identity, MAX_TARGET_IDENTITY_LENGTH);
  const projectId = normalizedString(value.projectId, MAX_PROJECT_ID_LENGTH);
  const persistedRevision = nonnegativeInteger(value.persistedRevision);
  const commitId = normalizedString(value.commitId, MAX_COMMIT_ID_LENGTH);
  const byteLength = nonnegativeInteger(value.byteLength, DEFAULT_CUGC_LIMITS.maxInputBytes);
  const lastModifiedHint = value.lastModifiedHint === null
    ? null
    : nonnegativeInteger(value.lastModifiedHint);
  if (identity === null
    || projectId === null
    || persistedRevision === null
    || commitId === null
    || byteLength === null
    || lastModifiedHint === null && value.lastModifiedHint !== null
    || typeof value.sha256 !== "string"
    || !SHA256_PATTERN.test(value.sha256)) return null;
  return Object.freeze({
    identity,
    byteLength,
    lastModifiedHint,
    sha256: value.sha256,
    projectId,
    persistedRevision,
    commitId,
  });
}

function pendingRecord(value: unknown): PendingSaveRecord | null {
  if (!isRecord(value) || !exactKeys(value, [
    "kind",
    "targetIdentity",
    "projectId",
    "persistedRevision",
    "commitId",
    "candidateByteLength",
    "candidateSha256",
    "previousFingerprint",
  ])) return null;
  const recordKind = kind(value.kind);
  const targetIdentity = normalizedString(value.targetIdentity, MAX_TARGET_IDENTITY_LENGTH);
  const projectId = normalizedString(value.projectId, MAX_PROJECT_ID_LENGTH);
  const persistedRevision = nonnegativeInteger(value.persistedRevision);
  const commitId = normalizedString(value.commitId, MAX_COMMIT_ID_LENGTH);
  const candidateByteLength = nonnegativeInteger(value.candidateByteLength, DEFAULT_CUGC_LIMITS.maxInputBytes);
  const previousFingerprint = value.previousFingerprint === null ? null : fingerprint(value.previousFingerprint);
  if (recordKind === null
    || targetIdentity === null
    || projectId === null
    || persistedRevision === null
    || commitId === null
    || candidateByteLength === null
    || typeof value.candidateSha256 !== "string"
    || !SHA256_PATTERN.test(value.candidateSha256)
    || value.previousFingerprint !== null && previousFingerprint === null
    || previousFingerprint !== null && (
      previousFingerprint.identity !== targetIdentity
      || previousFingerprint.projectId !== projectId
      || previousFingerprint.persistedRevision > persistedRevision
    )) return null;
  return Object.freeze({
    kind: recordKind,
    targetIdentity,
    projectId,
    persistedRevision,
    commitId,
    candidateByteLength,
    candidateSha256: value.candidateSha256,
    previousFingerprint,
  });
}

function encodedLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function journalKey(record: Pick<PendingSaveRecord, "projectId" | "targetIdentity">): string {
  return JSON.stringify([record.projectId, record.targetIdentity]);
}

// 中文：有界的 localStorage 日志；只存指纹与计数，不存候选字节。
/**
 * A bounded metadata-only restart journal. Candidate CUGC bytes are never
 * accepted by this API and belong in an isolated recovery SaveTarget.
 */
export class PendingSaveJournal {
  constructor(
    private readonly storage: PendingSaveJournalStorage,
    readonly storageKey = PENDING_SAVE_JOURNAL_KEY,
  ) {
    if (!storageKey) throw new TypeError("Pending save journal storageKey is required.");
  }

  #discardCorrupt(): void {
    try {
      this.storage.removeItem(this.storageKey);
    } catch {
      // A revoked storage capability is equivalent to an unavailable journal.
    }
  }

  #remove(): void {
    this.storage.removeItem(this.storageKey);
  }

  #load(): readonly PendingSaveRecord[] {
    let raw: string | null;
    try {
      raw = this.storage.getItem(this.storageKey);
    } catch {
      return [];
    }
    if (raw === null) return [];
    if (encodedLength(raw) > MAX_PENDING_SAVE_JOURNAL_BYTES) {
      this.#discardCorrupt();
      return [];
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      this.#discardCorrupt();
      return [];
    }
    if (!isRecord(value)
      || !exactKeys(value, ["version", "records"])
      || value.version !== 1
      || !Array.isArray(value.records)
      || value.records.length > MAX_PENDING_SAVE_RECORDS) {
      this.#discardCorrupt();
      return [];
    }
    const records = value.records.map(pendingRecord);
    if (records.some((record) => record === null)) {
      this.#discardCorrupt();
      return [];
    }
    const trusted = records as PendingSaveRecord[];
    const keys = trusted.map(journalKey);
    if (new Set(keys).size !== keys.length) {
      this.#discardCorrupt();
      return [];
    }
    return trusted;
  }

  #store(records: readonly PendingSaveRecord[]): void {
    if (records.length > MAX_PENDING_SAVE_RECORDS) {
      throw new RangeError(`Pending save journal exceeds ${MAX_PENDING_SAVE_RECORDS} records.`);
    }
    const envelope: JournalEnvelope = { version: 1, records };
    const serialized = JSON.stringify(envelope);
    if (encodedLength(serialized) > MAX_PENDING_SAVE_JOURNAL_BYTES) {
      throw new RangeError("Pending save journal exceeds its 64 KiB quota.");
    }
    this.storage.setItem(this.storageKey, serialized);
  }

  write(record: PendingSaveRecord): void {
    const normalized = pendingRecord(record);
    if (normalized === null) throw new TypeError("PendingSaveRecord is malformed or exceeds its quota.");
    const key = journalKey(normalized);
    const records = this.#load().filter((candidate) => journalKey(candidate) !== key);
    this.#store([...records, normalized]);
  }

  read(projectId: string, targetIdentity: string): PendingSaveRecord | null {
    const normalizedProjectId = normalizedString(projectId, MAX_PROJECT_ID_LENGTH);
    const normalizedTarget = normalizedString(targetIdentity, MAX_TARGET_IDENTITY_LENGTH);
    if (normalizedProjectId === null || normalizedTarget === null) return null;
    const found = this.#load().find((record) => (
      record.projectId === normalizedProjectId && record.targetIdentity === normalizedTarget
    ));
    return found ?? null;
  }

  list(projectId: string): readonly PendingSaveRecord[] {
    const normalizedProjectId = normalizedString(projectId, MAX_PROJECT_ID_LENGTH);
    if (normalizedProjectId === null) return Object.freeze([]);
    return Object.freeze(this.#load().filter((record) => record.projectId === normalizedProjectId));
  }

  clear(projectId: string, targetIdentity: string): void {
    const normalizedProjectId = normalizedString(projectId, MAX_PROJECT_ID_LENGTH);
    const normalizedTarget = normalizedString(targetIdentity, MAX_TARGET_IDENTITY_LENGTH);
    if (normalizedProjectId === null || normalizedTarget === null) return;
    const records = this.#load().filter((record) => (
      record.projectId !== normalizedProjectId || record.targetIdentity !== normalizedTarget
    ));
    if (records.length === 0) this.#remove();
    else this.#store(records);
  }

  clearProject(projectId: string): void {
    const normalizedProjectId = normalizedString(projectId, MAX_PROJECT_ID_LENGTH);
    if (normalizedProjectId === null) return;
    const records = this.#load().filter((record) => record.projectId !== normalizedProjectId);
    if (records.length === 0) this.#remove();
    else this.#store(records);
  }

  clearAll(): void {
    this.#remove();
  }
}

// 中文：受限环境下返回 null，不因 storage 访问异常而崩溃。
/** Resolve the browser's persistent journal without crashing restricted modes. */
export function browserPendingSaveJournal(
  injectedStorage?: PendingSaveJournalStorage,
): PendingSaveJournal | null {
  if (injectedStorage) return new PendingSaveJournal(injectedStorage);
  try {
    const storage = globalThis.localStorage;
    return storage ? new PendingSaveJournal(storage) : null;
  } catch {
    return null;
  }
}
