// 中文：保存协调——修订号与 CAS 校验、验证后确认、重启恢复。
import { sha256Hex } from "../api/sha256";

export interface SaveCandidateIdentity {
  readonly projectId: string;
  readonly persistedRevision: number;
  readonly commitId: string;
}

/** Validate the supplied content; its identity is reusable for identical bytes. */
export type SaveCandidateVerifier = (
  bytes: Uint8Array,
) => SaveCandidateIdentity | Promise<SaveCandidateIdentity>;

export type SaveTargetKind = "main" | "recovery";

export interface SaveTargetSnapshot {
  /** Stable platform identity (for example, a FileSystemHandle identity token). */
  readonly identity: string;
  readonly bytes: Uint8Array;
  /** Optimization hint only; content equality is decided by SHA-256. */
  readonly lastModifiedHint?: number | null;
}

export interface SaveTarget {
  readonly kind: SaveTargetKind;
  readonly identity: string;
  /**
   * Optional advisory permission/name check, called before expensive encoding.
   * Must not write. Success does not replace the final CAS and write checks.
   */
  prepare?(): Promise<void>;
  /** `null` means the selected target does not exist yet. */
  read(): Promise<SaveTargetSnapshot | null>;
  /** Resolves only after the platform adapter's write/close boundary. */
  write(bytes: Uint8Array): Promise<void>;
}

export interface TargetFingerprint extends SaveCandidateIdentity {
  readonly identity: string;
  readonly byteLength: number;
  readonly lastModifiedHint: number | null;
  /** Unkeyed SHA-256 for byte equality and accidental-corruption detection only. */
  readonly sha256: string;
}

export type SaveCoordinatorErrorCode =
  | "SAVE_CANDIDATE_INVALID"
  | "SAVE_CANDIDATE_IDENTITY_MISMATCH"
  | "SAVE_REVISION_INVALID"
  | "SAVE_TARGET_EXTERNALLY_MODIFIED"
  | "SAVE_TARGET_IDENTITY_CHANGED"
  | "SAVE_TARGET_EXISTS"
  | "SAVE_TARGET_UNAVAILABLE"
  | "SAVE_PERMISSION_REQUIRED"
  | "SAVE_PERMISSION_DENIED"
  | "SAVE_WRITE_UNSUPPORTED"
  | "SAVE_TARGET_LOCKED"
  | "SAVE_COMMIT_VERIFY_FAILED"
  | "SAVE_RACE_DETECTED"
  | "SAVE_COMMIT_UNCERTAIN"
  | "SAVE_STALE_COMPLETION";

export type SaveStage =
  | "candidate-verify"
  | "lock"
  | "precondition"
  | "write"
  | "post-verify"
  | "acknowledge"
  | "reconcile";

export class SaveCoordinatorError extends Error {
  constructor(
    readonly code: SaveCoordinatorErrorCode,
    message: string,
    readonly stage: SaveStage,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SaveCoordinatorError";
  }
}

function saveFailure(
  code: SaveCoordinatorErrorCode,
  message: string,
  stage: SaveStage,
  cause?: unknown,
): never {
  throw new SaveCoordinatorError(code, message, stage, cause === undefined ? undefined : { cause });
}

function copiedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(bytes);
}

function validIdentity(identity: SaveCandidateIdentity): boolean {
  return typeof identity.projectId === "string"
    && identity.projectId.length > 0
    && Number.isSafeInteger(identity.persistedRevision)
    && identity.persistedRevision >= 0
    && typeof identity.commitId === "string"
    && identity.commitId.length > 0;
}

function domErrorName(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "name" in error
    ? String((error as { name?: unknown }).name)
    : undefined;
}

function classifyPlatformFailure(error: unknown, stage: SaveStage): never {
  if (error instanceof SaveCoordinatorError) throw error;
  const name = domErrorName(error);
  // Adapters can reject before opening a write stream. Keep those known causes
  // distinct from an unknown write/close result, without importing browser I/O.
  if (name === "FileSystemSourceError" && typeof error === "object" && error !== null && "code" in error) {
    switch (error.code) {
      case "WRITE_PERMISSION_REQUIRED":
        saveFailure("SAVE_PERMISSION_REQUIRED", "Save target write permission requires a new user action.", stage, error);
      case "WRITE_PERMISSION_DENIED":
        saveFailure("SAVE_PERMISSION_DENIED", "Save target permission was denied or revoked.", stage, error);
      case "NAME_TAKEN":
        saveFailure("SAVE_TARGET_EXISTS", "A file with the requested save name already exists.", stage, error);
      case "DIRECTORY_CHANGED":
      case "DIRECTORY_NOT_FOUND":
        saveFailure("SAVE_TARGET_UNAVAILABLE", "The save target directory or file is no longer available.", stage, error);
      case "UNSUPPORTED":
        saveFailure("SAVE_WRITE_UNSUPPORTED", "This browser does not support writing to the save target.", stage, error);
    }
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    saveFailure("SAVE_PERMISSION_DENIED", "Save target permission was denied or revoked.", stage, error);
  }
  if (
    name === "InvalidStateError"
    || name === "NoModificationAllowedError"
    || name === "AbortError"
  ) {
    saveFailure("SAVE_TARGET_LOCKED", "Save target is locked or unavailable.", stage, error);
  }
  if (stage === "write" || stage === "post-verify") {
    saveFailure(
      "SAVE_COMMIT_UNCERTAIN",
      "The platform did not prove whether the save commit completed.",
      stage,
      error,
    );
  }
  saveFailure("SAVE_COMMIT_UNCERTAIN", "The save target could not be verified.", stage, error);
}

/** Every caller owns these bytes; external verifiers/targets only receive copies. */
async function digest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const buffer = bytes.buffer instanceof ArrayBuffer
    && bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer
    : copiedBytes(bytes).buffer;
  return sha256Hex(buffer);
}

/** Authorize/check early while preserving the adapter's actionable failure. */
export async function prepareSaveTarget(target: SaveTarget): Promise<void> {
  try {
    await target.prepare?.();
  } catch (error) {
    classifyPlatformFailure(error, "precondition");
  }
}

/** mtime is a hint; stable identity + length + strong content digest decide equality. */
export function fingerprintsEqual(
  left: TargetFingerprint,
  right: TargetFingerprint,
): boolean {
  return left.identity === right.identity
    && left.byteLength === right.byteLength
    && left.sha256 === right.sha256
    && left.projectId === right.projectId
    && left.persistedRevision === right.persistedRevision
    && left.commitId === right.commitId;
}

async function verifiedIdentity(
  verifier: SaveCandidateVerifier,
  bytes: Uint8Array,
  stage: SaveStage,
): Promise<SaveCandidateIdentity> {
  let identity: SaveCandidateIdentity;
  try {
    identity = await verifier(copiedBytes(bytes));
  } catch (error) {
    saveFailure("SAVE_CANDIDATE_INVALID", "CUGC candidate validation failed.", stage, error);
  }
  if (!validIdentity(identity)) {
    saveFailure("SAVE_CANDIDATE_INVALID", "Candidate verifier returned malformed identity.", stage);
  }
  return Object.freeze({ ...identity });
}

async function fingerprintSnapshot(
  snapshot: SaveTargetSnapshot,
  verifier: SaveCandidateVerifier,
  stage: SaveStage,
): Promise<TargetFingerprint> {
  if (!snapshot.identity) {
    saveFailure("SAVE_TARGET_IDENTITY_CHANGED", "Save target identity is missing.", stage);
  }
  const bytes = copiedBytes(snapshot.bytes);
  const identity = await verifiedIdentity(verifier, bytes, stage);
  return Object.freeze({
    identity: snapshot.identity,
    byteLength: bytes.byteLength,
    lastModifiedHint: snapshot.lastModifiedHint ?? null,
    sha256: await digest(bytes),
    ...identity,
  });
}

export async function fingerprintSaveTarget(
  target: SaveTarget,
  verifier: SaveCandidateVerifier,
): Promise<TargetFingerprint | null> {
  let snapshot: SaveTargetSnapshot | null;
  try {
    snapshot = await target.read();
  } catch (error) {
    return classifyPlatformFailure(error, "precondition");
  }
  if (snapshot === null) return null;
  if (snapshot.identity !== target.identity) {
    saveFailure("SAVE_TARGET_IDENTITY_CHANGED", "Save target was moved or replaced.", "precondition");
  }
  return fingerprintSnapshot(snapshot, verifier, "precondition");
}

export interface SaveExternalLock {
  <T>(name: string, action: () => Promise<T>): Promise<T>;
}

/** Use Web Locks when available; callers can inject this into SaveCoordinator. */
export function navigatorSaveExternalLock(): SaveExternalLock | undefined {
  const manager = globalThis.navigator?.locks;
  if (!manager) return undefined;
  return <T>(name: string, action: () => Promise<T>) => (
    manager.request(name, { mode: "exclusive" }, action) as unknown as Promise<T>
  );
}

class SerialTargetQueue {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(identity: string, action: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(identity) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.#tails.set(identity, tail);
    await previous.catch(() => undefined);
    try {
      return await action();
    } finally {
      release();
      if (this.#tails.get(identity) === tail) this.#tails.delete(identity);
    }
  }
}

export interface PendingSaveRecord extends SaveCandidateIdentity {
  readonly kind: SaveTargetKind;
  readonly targetIdentity: string;
  readonly candidateByteLength: number;
  readonly candidateSha256: string;
  readonly previousFingerprint: TargetFingerprint | null;
}

export interface SaveRequest {
  readonly snapshotRevision: number;
  readonly commitId: string;
  readonly candidate: Uint8Array;
  readonly target: SaveTarget;
  /** null means an intentionally new, currently absent target. */
  readonly expectedFingerprint: TargetFingerprint | null;
  /** Persist an OPFS journal before the platform write if restart recovery is desired. */
  readonly onPendingRecord?: (record: PendingSaveRecord) => void | Promise<void>;
}

export interface SaveResult {
  readonly kind: SaveTargetKind;
  readonly acknowledged: boolean;
  readonly snapshotRevision: number;
  readonly currentRevision: number;
  readonly lastSavedRevision: number | null;
  readonly lastRecoveryRevision: number | null;
  readonly dirty: boolean;
  readonly fingerprint: TargetFingerprint;
  readonly pendingRecord: PendingSaveRecord;
}

export interface DownloadCopyRequest {
  readonly snapshotRevision: number;
  readonly commitId: string;
  readonly candidate: Uint8Array;
  readonly download: (bytes: Uint8Array) => void | Promise<void>;
}

export interface DownloadCopyResult {
  readonly acknowledged: false;
  readonly bound: false;
  readonly snapshotRevision: number;
  readonly currentRevision: number;
  readonly lastSavedRevision: number | null;
  readonly dirty: boolean;
}

export interface SaveCoordinatorOptions {
  readonly projectId: string;
  /** Project revision is read again at acknowledgement time. */
  readonly currentRevision: () => number;
  readonly verifier: SaveCandidateVerifier;
  readonly lastSavedRevision?: number | null;
  readonly lastRecoveryRevision?: number | null;
  readonly committedFingerprint?: TargetFingerprint | null;
  readonly boundTargetIdentity?: string | null;
  readonly externalLock?: SaveExternalLock;
}

// 中文：协调确认状态而非编码；同一目标串行化，Web Lock 跨标签保护。
/**
 * Revision-aware optimistic save coordinator.
 *
 * It owns acknowledgement state, not project encoding or platform-specific
 * handles.  Every main/recovery target is locally serialized; an injected Web
 * Lock extends the final CAS/write/readback critical section across tabs.
 */
export class SaveCoordinator {
  readonly projectId: string;
  readonly #currentRevision: () => number;
  readonly #verifier: SaveCandidateVerifier;
  readonly #externalLock?: SaveExternalLock;
  readonly #queue = new SerialTargetQueue();
  readonly #highestCommittedRequest = new Map<string, number>();
  #requestSequence = 0;
  #latestAcknowledgedRequest = 0;
  #lastSavedRevision: number | null;
  #lastRecoveryRevision: number | null;
  #committedFingerprint: TargetFingerprint | null;
  #boundTargetIdentity: string | null;

  constructor(options: SaveCoordinatorOptions) {
    if (!options.projectId) throw new TypeError("SaveCoordinator projectId is required.");
    this.projectId = options.projectId;
    this.#currentRevision = options.currentRevision;
    this.#verifier = options.verifier;
    this.#externalLock = options.externalLock;
    this.#lastSavedRevision = options.lastSavedRevision ?? null;
    this.#lastRecoveryRevision = options.lastRecoveryRevision ?? null;
    this.#committedFingerprint = options.committedFingerprint ?? null;
    this.#boundTargetIdentity = options.boundTargetIdentity ?? null;
    this.#assertState();
  }

  get currentRevision(): number {
    const revision = this.#currentRevision();
    if (!Number.isSafeInteger(revision) || revision < 0) {
      saveFailure("SAVE_REVISION_INVALID", "Project currentRevision is invalid.", "acknowledge");
    }
    return revision;
  }

  get lastSavedRevision(): number | null {
    return this.#lastSavedRevision;
  }

  get lastRecoveryRevision(): number | null {
    return this.#lastRecoveryRevision;
  }

  get committedFingerprint(): TargetFingerprint | null {
    return this.#committedFingerprint;
  }

  get boundTargetIdentity(): string | null {
    return this.#boundTargetIdentity;
  }

  get dirty(): boolean {
    return this.#lastSavedRevision === null || this.#lastSavedRevision !== this.currentRevision;
  }

  #assertState(): void {
    const current = this.currentRevision;
    for (const [label, revision] of [
      ["lastSavedRevision", this.#lastSavedRevision],
      ["lastRecoveryRevision", this.#lastRecoveryRevision],
    ] as const) {
      if (revision !== null && (!Number.isSafeInteger(revision) || revision < 0 || revision > current)) {
        saveFailure("SAVE_REVISION_INVALID", `${label} is outside the project revision range.`, "acknowledge");
      }
    }
  }

  async #verifyRequest(
    snapshotRevision: number,
    commitId: string,
    candidate: Uint8Array,
  ): Promise<{ bytes: Uint8Array<ArrayBuffer>; identity: SaveCandidateIdentity; sha256: string }> {
    const current = this.currentRevision;
    if (!Number.isSafeInteger(snapshotRevision) || snapshotRevision < 0 || snapshotRevision > current) {
      saveFailure("SAVE_REVISION_INVALID", "snapshotRevision is outside the current project history.", "candidate-verify");
    }
    if (this.#lastSavedRevision !== null && snapshotRevision < this.#lastSavedRevision) {
      saveFailure("SAVE_STALE_COMPLETION", "Candidate revision predates the latest acknowledged save.", "candidate-verify");
    }
    const bytes = copiedBytes(candidate);
    const identity = await verifiedIdentity(this.#verifier, bytes, "candidate-verify");
    if (
      identity.projectId !== this.projectId
      || identity.persistedRevision !== snapshotRevision
      || identity.commitId !== commitId
    ) {
      saveFailure(
        "SAVE_CANDIDATE_IDENTITY_MISMATCH",
        "Candidate projectId/revision/commitId does not match the frozen snapshot.",
        "candidate-verify",
      );
    }
    return { bytes, identity, sha256: await digest(bytes) };
  }

  async #readForCas(target: SaveTarget): Promise<SaveTargetSnapshot | null> {
    try {
      const snapshot = await target.read();
      if (snapshot !== null && snapshot.identity !== target.identity) {
        saveFailure("SAVE_TARGET_IDENTITY_CHANGED", "Save target was moved or replaced.", "precondition");
      }
      return snapshot;
    } catch (error) {
      return classifyPlatformFailure(error, "precondition");
    }
  }

  async #assertCas(
    target: SaveTarget,
    expected: TargetFingerprint | null,
  ): Promise<SaveTargetSnapshot | null> {
    if (expected !== null && expected.identity !== target.identity) {
      saveFailure(
        "SAVE_TARGET_IDENTITY_CHANGED",
        "Expected fingerprint belongs to a different save target.",
        "precondition",
      );
    }
    const actual = await this.#readForCas(target);
    if (actual === null) {
      if (expected !== null) {
        saveFailure("SAVE_TARGET_EXTERNALLY_MODIFIED", "The expected save target was removed.", "precondition");
      }
      return null;
    }
    if (expected === null) {
      saveFailure(
        "SAVE_TARGET_EXTERNALLY_MODIFIED",
        "A supposedly new save target already contains data.",
        "precondition",
      );
    }
    const actualBytes = copiedBytes(actual.bytes);
    const actualHash = await digest(actualBytes);
    if (actualBytes.byteLength !== expected.byteLength || actualHash !== expected.sha256) {
      saveFailure(
        "SAVE_TARGET_EXTERNALLY_MODIFIED",
        "Save target bytes changed since the expected fingerprint was recorded.",
        "precondition",
      );
    }
    return actual;
  }

  async #postVerify(
    target: SaveTarget,
    candidate: { bytes: Uint8Array; identity: SaveCandidateIdentity; sha256: string },
  ): Promise<TargetFingerprint> {
    let snapshot: SaveTargetSnapshot | null;
    try {
      snapshot = await target.read();
    } catch (error) {
      return classifyPlatformFailure(error, "post-verify");
    }
    if (snapshot === null) {
      saveFailure("SAVE_COMMIT_VERIFY_FAILED", "Save target disappeared after write/close.", "post-verify");
    }
    if (snapshot.identity !== target.identity) {
      saveFailure("SAVE_RACE_DETECTED", "Save target identity changed after CAS.", "post-verify");
    }
    const bytes = copiedBytes(snapshot.bytes);
    const hash = await digest(bytes);
    if (bytes.byteLength !== candidate.bytes.byteLength || hash !== candidate.sha256) {
      saveFailure("SAVE_RACE_DETECTED", "Readback contains third-party or partial bytes.", "post-verify");
    }
    // Full readback length + SHA-256 match the already validated frozen bytes.
    // Reuse their content identity instead of decoding/verifying them again.
    return Object.freeze({
      identity: snapshot.identity,
      byteLength: bytes.byteLength,
      lastModifiedHint: snapshot.lastModifiedHint ?? null,
      sha256: hash,
      ...candidate.identity,
    });
  }

  // 中文：校验候选→记录待保存日志→入队→CAS 写入→回读确认。
  async save(request: SaveRequest): Promise<SaveResult> {
    if (!request.target.identity) throw new TypeError("Save target identity is required.");
    const sequence = ++this.#requestSequence;
    const candidate = await this.#verifyRequest(
      request.snapshotRevision,
      request.commitId,
      request.candidate,
    );
    const pendingRecord: PendingSaveRecord = Object.freeze({
      kind: request.target.kind,
      targetIdentity: request.target.identity,
      projectId: candidate.identity.projectId,
      persistedRevision: candidate.identity.persistedRevision,
      commitId: candidate.identity.commitId,
      candidateByteLength: candidate.bytes.byteLength,
      candidateSha256: candidate.sha256,
      previousFingerprint: request.expectedFingerprint,
    });
    if (request.onPendingRecord) await request.onPendingRecord(pendingRecord);

    return this.#queue.run(request.target.identity, async () => {
      const commit = async (): Promise<SaveResult> => {
        const previousCommitted = this.#highestCommittedRequest.get(request.target.identity) ?? 0;
        if (sequence < previousCommitted) {
          saveFailure(
            "SAVE_STALE_COMPLETION",
            "A newer request already committed to this target.",
            "lock",
          );
        }
        await this.#assertCas(request.target, request.expectedFingerprint);
        const recheckedCommitted = this.#highestCommittedRequest.get(request.target.identity) ?? 0;
        if (sequence < recheckedCommitted) {
          saveFailure("SAVE_STALE_COMPLETION", "A newer request won the save race.", "precondition");
        }
        try {
          await request.target.write(copiedBytes(candidate.bytes));
        } catch (error) {
          return classifyPlatformFailure(error, "write");
        }
        const fingerprint = await this.#postVerify(request.target, candidate);
        this.#highestCommittedRequest.set(request.target.identity, sequence);

        let acknowledged = false;
        if (request.target.kind === "recovery") {
          this.#lastRecoveryRevision = Math.max(this.#lastRecoveryRevision ?? -1, request.snapshotRevision);
        } else if (sequence >= this.#latestAcknowledgedRequest) {
          this.#latestAcknowledgedRequest = sequence;
          this.#lastSavedRevision = request.snapshotRevision;
          this.#committedFingerprint = fingerprint;
          this.#boundTargetIdentity = request.target.identity;
          acknowledged = true;
        }
        const currentRevision = this.currentRevision;
        this.#assertState();
        return Object.freeze({
          kind: request.target.kind,
          acknowledged,
          snapshotRevision: request.snapshotRevision,
          currentRevision,
          lastSavedRevision: this.#lastSavedRevision,
          lastRecoveryRevision: this.#lastRecoveryRevision,
          dirty: this.#lastSavedRevision === null || this.#lastSavedRevision !== currentRevision,
          fingerprint,
          pendingRecord,
        });
      };
      if (!this.#externalLock) return commit();
      try {
        return await this.#externalLock(`cugc-save:${request.target.identity}`, commit);
      } catch (error) {
        return classifyPlatformFailure(error, "lock");
      }
    });
  }

  /** Trigger a browser download without acknowledging or binding a main target. */
  async downloadCopy(request: DownloadCopyRequest): Promise<DownloadCopyResult> {
    const candidate = await this.#verifyRequest(
      request.snapshotRevision,
      request.commitId,
      request.candidate,
    );
    await request.download(copiedBytes(candidate.bytes));
    const currentRevision = this.currentRevision;
    return Object.freeze({
      acknowledged: false,
      bound: false,
      snapshotRevision: request.snapshotRevision,
      currentRevision,
      lastSavedRevision: this.#lastSavedRevision,
      dirty: this.#lastSavedRevision === null || this.#lastSavedRevision !== currentRevision,
    });
  }

  // 中文：重启后根据实际字节判定已提交/未提交/不确定，不执行写入。
  /**
   * Reconcile a crash after write/close but before acknowledgement.
   * No write occurs: exact candidate => committed, exact old fingerprint =>
   * not committed, and every third state remains uncertain/Dirty.
   */
  async reconcileAfterRestart(
    target: SaveTarget,
    pending: PendingSaveRecord,
  ): Promise<RestartReconcileResult> {
    if (target.identity !== pending.targetIdentity || target.kind !== pending.kind) {
      return Object.freeze({ status: "uncertain", fingerprint: null, dirty: this.dirty });
    }
    let snapshot: SaveTargetSnapshot | null;
    try {
      snapshot = await target.read();
    } catch (error) {
      classifyPlatformFailure(error, "reconcile");
    }
    if (snapshot === null) {
      const status = pending.previousFingerprint === null ? "not-committed" : "uncertain";
      return Object.freeze({ status, fingerprint: null, dirty: this.dirty });
    }
    if (snapshot.identity !== target.identity) {
      return Object.freeze({ status: "uncertain", fingerprint: null, dirty: this.dirty });
    }
    const bytes = copiedBytes(snapshot.bytes);
    const hash = await digest(bytes);
    if (bytes.byteLength === pending.candidateByteLength && hash === pending.candidateSha256) {
      let fingerprint: TargetFingerprint;
      try {
        fingerprint = await fingerprintSnapshot(snapshot, this.#verifier, "reconcile");
      } catch {
        return Object.freeze({ status: "uncertain", fingerprint: null, dirty: this.dirty });
      }
      if (
        fingerprint.projectId !== pending.projectId
        || fingerprint.persistedRevision !== pending.persistedRevision
        || fingerprint.commitId !== pending.commitId
        || pending.persistedRevision > this.currentRevision
      ) {
        return Object.freeze({ status: "uncertain", fingerprint, dirty: this.dirty });
      }
      if (pending.kind === "recovery") {
        this.#lastRecoveryRevision = Math.max(this.#lastRecoveryRevision ?? -1, pending.persistedRevision);
      } else if (this.#lastSavedRevision === null || pending.persistedRevision >= this.#lastSavedRevision) {
        this.#lastSavedRevision = pending.persistedRevision;
        this.#committedFingerprint = fingerprint;
        this.#boundTargetIdentity = target.identity;
      }
      this.#assertState();
      return Object.freeze({ status: "committed", fingerprint, dirty: this.dirty });
    }
    const previous = pending.previousFingerprint;
    if (
      previous !== null
      && previous.identity === snapshot.identity
      && previous.byteLength === bytes.byteLength
      && previous.sha256 === hash
    ) {
      return Object.freeze({ status: "not-committed", fingerprint: previous, dirty: this.dirty });
    }
    return Object.freeze({ status: "uncertain", fingerprint: null, dirty: this.dirty });
  }
}

export interface RestartReconcileResult {
  readonly status: "committed" | "not-committed" | "uncertain";
  readonly fingerprint: TargetFingerprint | null;
  readonly dirty: boolean;
}
