// 中文：崩溃恢复——基于 OPFS 的兜底快照读写与重生绑定。
import { sha256Hex } from "../api/sha256";
import { DEFAULT_CUGC_LIMITS } from "./cugc";
import {
  SaveCoordinator,
  SaveCoordinatorError,
  fingerprintSaveTarget,
  navigatorSaveExternalLock,
  type SaveCandidateVerifier,
  type SaveExternalLock,
  type SaveTarget,
  type SaveTargetSnapshot,
  type TargetFingerprint,
} from "./saveCoordinator";

export const OPFS_RECOVERY_DIRECTORY = "calabiyau-map-engine-recovery-v1";

const MAX_SCOPE_LENGTH = 4_096;

export interface OpfsFileLike {
  readonly size: number;
  readonly lastModified?: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface OpfsWritableLike {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface OpfsFileHandleLike {
  getFile(): Promise<OpfsFileLike>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<OpfsWritableLike>;
}

export interface OpfsDirectoryHandleLike {
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<OpfsDirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandleLike>;
}

export interface OpfsRecoveryDependencies {
  readonly getDirectory?: () => Promise<OpfsDirectoryHandleLike>;
}

function validScope(value: string): boolean {
  return value.length > 0
    && value.length <= MAX_SCOPE_LENGTH
    && !value.includes("\0")
    && value === value.normalize("NFC");
}

function copiedBytes(bytes: Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  return bytes instanceof Uint8Array
    ? Uint8Array.from(bytes)
    : Uint8Array.from(new Uint8Array(bytes));
}

function notFound(error: unknown): boolean {
  return error !== null
    && typeof error === "object"
    && "name" in error
    && String((error as { name?: unknown }).name) === "NotFoundError";
}

function browserGetDirectory(): (() => Promise<OpfsDirectoryHandleLike>) | undefined {
  const storage = globalThis.navigator?.storage as StorageManager & {
    getDirectory?: () => Promise<FileSystemDirectoryHandle>;
  };
  if (typeof storage?.getDirectory !== "function") return undefined;
  return async () => storage.getDirectory!() as unknown as OpfsDirectoryHandleLike;
}

async function slotDigest(projectId: string, targetIdentity: string): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([projectId, targetIdentity]));
  return sha256Hex(Uint8Array.from(bytes).buffer);
}

// 中文：打开项目/目标作用域的 OPFS 恢复槽，不触碰用户主文件。
/**
 * Open a project/target-scoped OPFS recovery slot. The dedicated directory and
 * recovery-only identity prevent it from ever acknowledging or replacing the
 * user's main CUGC target. Unsupported/restricted browser contexts return null.
 */
export async function createOpfsRecoverySaveTarget(
  projectId: string,
  targetIdentity: string,
  dependencies: OpfsRecoveryDependencies = {},
): Promise<SaveTarget | null> {
  if (!validScope(projectId) || !validScope(targetIdentity)) {
    throw new TypeError("An OPFS recovery target requires bounded NFC project and target identities.");
  }
  const getDirectory = dependencies.getDirectory ?? browserGetDirectory();
  if (!getDirectory) return null;

  let directory: OpfsDirectoryHandleLike;
  try {
    const root = await getDirectory();
    directory = await root.getDirectoryHandle(OPFS_RECOVERY_DIRECTORY, { create: true });
  } catch {
    return null;
  }

  const digest = await slotDigest(projectId, targetIdentity);
  const fileName = `${digest}.cugc`;
  const identity = `opfs-recovery:v1:${digest}`;

  const read = async (): Promise<SaveTargetSnapshot | null> => {
    let handle: OpfsFileHandleLike;
    try {
      handle = await directory.getFileHandle(fileName);
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    const file = await handle.getFile();
    if (!Number.isSafeInteger(file.size) || file.size < 0) {
      throw new TypeError("OPFS recovery candidate reported an invalid byte length.");
    }
    if (file.size > DEFAULT_CUGC_LIMITS.maxInputBytes) {
      throw new RangeError("OPFS recovery candidate exceeds the CUGC input byte quota.");
    }
    const buffer = await file.arrayBuffer();
    if (buffer.byteLength > DEFAULT_CUGC_LIMITS.maxInputBytes) {
      throw new RangeError("OPFS recovery candidate exceeds the CUGC input byte quota.");
    }
    return Object.freeze({
      identity,
      bytes: copiedBytes(buffer),
      lastModifiedHint: Number.isSafeInteger(file.lastModified) && (file.lastModified as number) >= 0
        ? file.lastModified as number
        : null,
    });
  };

  const write = async (bytes: Uint8Array): Promise<void> => {
    const owned = copiedBytes(bytes);
    const handle = await directory.getFileHandle(fileName, { create: true });
    const writable = await handle.createWritable({ keepExistingData: false });
    try {
      await writable.write(owned);
      await writable.close();
    } catch (error) {
      try {
        await writable.abort?.();
      } catch {
        // Preserve the primary write/close failure for SaveCoordinator.
      }
      throw error;
    }
  };

  return Object.freeze({ kind: "recovery" as const, identity, read, write });
}

export type RebindOpfsRecoveryStatus =
  | "unavailable"
  | "empty"
  | "unchanged"
  | "migrated"
  | "destination-present"
  | "conflict";

export interface RebindOpfsRecoveryOptions {
  readonly verifier: SaveCandidateVerifier;
  readonly externalLock?: SaveExternalLock;
  readonly dependencies?: OpfsRecoveryDependencies;
}

export interface ReboundOpfsRecoveryTarget {
  readonly status: RebindOpfsRecoveryStatus;
  /** The target App may safely keep bound after this result. */
  readonly target: SaveTarget | null;
  /** Fingerprint of `target`, including the retained source on conflict. */
  readonly fingerprint: TargetFingerprint | null;
  /** Populated only when source and destination contain divergent candidates. */
  readonly conflictingDestinationFingerprint?: TargetFingerprint;
}

function sameCandidateContent(left: TargetFingerprint, right: TargetFingerprint): boolean {
  return left.byteLength === right.byteLength
    && left.sha256 === right.sha256
    && left.projectId === right.projectId
    && left.persistedRevision === right.persistedRevision
    && left.commitId === right.commitId;
}

export type DiscoverOpfsRecoveryStatus =
  | "unavailable"
  | "empty"
  | "available"
  | "invalid"
  | "project-mismatch";

export interface DiscoverOpfsRecoveryOptions {
  readonly verifier: SaveCandidateVerifier;
  readonly dependencies?: OpfsRecoveryDependencies;
}

export interface DiscoveredOpfsRecoveryTarget {
  readonly status: DiscoverOpfsRecoveryStatus;
  /** Present only after the candidate and project identity both validate. */
  readonly target: SaveTarget | null;
  /** Owned candidate bytes; never exposed for invalid or foreign content. */
  readonly candidate: Uint8Array | null;
  readonly fingerprint: TargetFingerprint | null;
}

// 中文：只查已知项目与目标标识对应的槽，不枚举目录。
/**
 * Discover one exact recovery slot for a persisted draft.
 *
 * This deliberately cannot enumerate OPFS: callers must already possess the
 * draft's project id and reconstruct its intended main-target identity. A
 * malformed or foreign candidate is neither returned nor exposed as a target,
 * preventing later autosave from overwriting evidence that was not accepted.
 */
export async function discoverOpfsRecoverySaveTarget(
  projectId: string,
  intendedMainTargetIdentity: string,
  options: DiscoverOpfsRecoveryOptions,
): Promise<DiscoveredOpfsRecoveryTarget> {
  const target = await createOpfsRecoverySaveTarget(
    projectId,
    intendedMainTargetIdentity,
    options.dependencies,
  );
  if (!target) {
    return Object.freeze({ status: "unavailable", target: null, candidate: null, fingerprint: null });
  }

  let snapshot: SaveTargetSnapshot | null;
  try {
    snapshot = await target.read();
  } catch {
    return Object.freeze({ status: "invalid", target: null, candidate: null, fingerprint: null });
  }
  if (!snapshot) {
    return Object.freeze({ status: "empty", target: null, candidate: null, fingerprint: null });
  }
  if (snapshot.identity !== target.identity) {
    return Object.freeze({ status: "invalid", target: null, candidate: null, fingerprint: null });
  }

  const candidate = Uint8Array.from(snapshot.bytes);
  let identity;
  try {
    identity = await options.verifier(candidate);
  } catch {
    return Object.freeze({ status: "invalid", target: null, candidate: null, fingerprint: null });
  }
  if (identity.projectId !== projectId) {
    return Object.freeze({ status: "project-mismatch", target: null, candidate: null, fingerprint: null });
  }
  if (!Number.isSafeInteger(identity.persistedRevision)
    || identity.persistedRevision < 0
    || typeof identity.commitId !== "string"
    || identity.commitId.length === 0) {
    return Object.freeze({ status: "invalid", target: null, candidate: null, fingerprint: null });
  }

  const fingerprint: TargetFingerprint = Object.freeze({
    identity: target.identity,
    byteLength: candidate.byteLength,
    lastModifiedHint: snapshot.lastModifiedHint ?? null,
    sha256: await sha256Hex(candidate.buffer),
    projectId: identity.projectId,
    persistedRevision: identity.persistedRevision,
    commitId: identity.commitId,
  });
  return Object.freeze({
    status: "available",
    target,
    candidate: Uint8Array.from(candidate),
    fingerprint,
  });
}

// 中文：主目标改名/移动后重新绑定恢复槽，旧槽保留不删除。
/**
 * Re-scope a project's recovery slot after its main target is renamed or moved.
 *
 * The old slot is deliberately never deleted.  An existing destination wins
 * without being overwritten, while an empty destination receives the exact old
 * candidate through SaveCoordinator's verifier, CAS and post-readback contract.
 * This makes a path rebind recoverable even if the page stops between migration
 * and publishing the new binding.
 */
export async function rebindOpfsRecoverySaveTarget(
  projectId: string,
  nextMainTargetIdentity: string,
  previousTarget: SaveTarget | null,
  options: RebindOpfsRecoveryOptions,
): Promise<ReboundOpfsRecoveryTarget> {
  const target = await createOpfsRecoverySaveTarget(
    projectId,
    nextMainTargetIdentity,
    options.dependencies,
  );
  if (!target) return Object.freeze({ status: "unavailable", target: null, fingerprint: null });
  if (previousTarget?.identity === target.identity) {
    const fingerprint = await fingerprintSaveTarget(target, options.verifier);
    return Object.freeze({ status: "unchanged", target, fingerprint });
  }

  if (previousTarget && previousTarget.kind !== "recovery") {
    throw new TypeError("Only a recovery SaveTarget can be migrated into a recovery slot.");
  }

  const sourceFingerprint = previousTarget
    ? await fingerprintSaveTarget(previousTarget, options.verifier)
    : null;
  if (sourceFingerprint && sourceFingerprint.projectId !== projectId) {
    throw new Error("The previous recovery target belongs to another project.");
  }

  const destinationFingerprint = await fingerprintSaveTarget(target, options.verifier);
  if (destinationFingerprint) {
    if (destinationFingerprint.projectId !== projectId) {
      throw new Error("The destination recovery target belongs to another project.");
    }
    if (previousTarget && sourceFingerprint
      && !sameCandidateContent(sourceFingerprint, destinationFingerprint)) {
      return Object.freeze({
        status: "conflict",
        target: previousTarget,
        fingerprint: sourceFingerprint,
        conflictingDestinationFingerprint: destinationFingerprint,
      });
    }
    return Object.freeze({ status: "destination-present", target, fingerprint: destinationFingerprint });
  }
  if (!previousTarget) return Object.freeze({ status: "empty", target, fingerprint: null });

  const source = await previousTarget.read();
  if (!source) return Object.freeze({ status: "empty", target, fingerprint: null });
  if (source.identity !== previousTarget.identity) {
    throw new Error("The previous recovery target changed identity while being rebound.");
  }
  const candidate = Uint8Array.from(source.bytes);
  const identity = await options.verifier(candidate);
  if (identity.projectId !== projectId) {
    throw new Error("The previous recovery target belongs to another project.");
  }
  const candidateFingerprint: TargetFingerprint = Object.freeze({
    identity: previousTarget.identity,
    byteLength: candidate.byteLength,
    lastModifiedHint: source.lastModifiedHint ?? null,
    sha256: await sha256Hex(candidate.buffer),
    projectId: identity.projectId,
    persistedRevision: identity.persistedRevision,
    commitId: identity.commitId,
  });
  const coordinator = new SaveCoordinator({
    projectId,
    currentRevision: () => identity.persistedRevision,
    verifier: options.verifier,
    externalLock: options.externalLock ?? navigatorSaveExternalLock(),
  });
  try {
    const result = await coordinator.save({
      snapshotRevision: identity.persistedRevision,
      commitId: identity.commitId,
      candidate,
      target,
      expectedFingerprint: null,
    });
    return Object.freeze({ status: "migrated", target, fingerprint: result.fingerprint });
  } catch (error) {
    // Another same-origin tab may have populated the new slot after our first
    // read.  Keep its valid candidate and let App's normal recovery bind decide
    // whether it is newer; never replace it with the old-path candidate.
    if (error instanceof SaveCoordinatorError && error.code === "SAVE_TARGET_EXTERNALLY_MODIFIED") {
      const racedFingerprint = await fingerprintSaveTarget(target, options.verifier);
      if (racedFingerprint) {
        if (!sameCandidateContent(candidateFingerprint, racedFingerprint)) {
          return Object.freeze({
            status: "conflict",
            target: previousTarget,
            fingerprint: candidateFingerprint,
            conflictingDestinationFingerprint: racedFingerprint,
          });
        }
        return Object.freeze({ status: "destination-present", target, fingerprint: racedFingerprint });
      }
    }
    throw error;
  }
}
