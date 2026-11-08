import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  fingerprintSaveTarget,
  prepareSaveTarget,
  SaveCoordinator,
  SaveCoordinatorError,
  type PendingSaveRecord,
  type SaveCandidateIdentity,
  type SaveTarget,
  type SaveTargetKind,
  type TargetFingerprint,
} from "../project/saveCoordinator";

const PROJECT_ID = "project-fixture";

function candidate(revision: number, commitId = `commit-${revision}`): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(JSON.stringify({
    projectId: PROJECT_ID,
    persistedRevision: revision,
    commitId,
  }));
}

function verify(bytes: Uint8Array): SaveCandidateIdentity {
  const value = JSON.parse(new TextDecoder().decode(bytes)) as SaveCandidateIdentity;
  if (!value.projectId || !Number.isSafeInteger(value.persistedRevision) || !value.commitId) {
    throw new Error("invalid candidate");
  }
  return value;
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

class MemoryTarget implements SaveTarget {
  bytes: Uint8Array<ArrayBuffer> | null;
  mtime = 1;
  writes = 0;
  beforeWrite?: () => Promise<void>;
  afterWrite?: (target: MemoryTarget) => void | Promise<void>;
  readFailure?: unknown;
  writeFailure?: unknown;

  constructor(
    readonly kind: SaveTargetKind,
    readonly identity: string,
    initial: Uint8Array | null = null,
  ) {
    this.bytes = initial === null ? null : Uint8Array.from(initial);
  }

  async read() {
    if (this.readFailure !== undefined) throw this.readFailure;
    return this.bytes === null ? null : {
      identity: this.identity,
      bytes: Uint8Array.from(this.bytes),
      lastModifiedHint: this.mtime,
    };
  }

  async write(bytes: Uint8Array): Promise<void> {
    this.writes += 1;
    await this.beforeWrite?.();
    if (this.writeFailure !== undefined) throw this.writeFailure;
    this.bytes = Uint8Array.from(bytes);
    this.mtime += 1;
    await this.afterWrite?.(this);
  }

  externalReplace(bytes: Uint8Array): void {
    this.bytes = Uint8Array.from(bytes);
    this.mtime += 1;
  }
}

async function expectCode(action: () => unknown | Promise<unknown>, code: string): Promise<void> {
  try {
    await action();
    throw new Error("expected action to fail");
  } catch (error) {
    expect(error).toBeInstanceOf(SaveCoordinatorError);
    expect((error as SaveCoordinatorError).code).toBe(code);
  }
}

describe("SaveCoordinator revision/CAS contract", () => {
  it("validates once and acknowledges only after a full identical readback", async () => {
    const verifier = vi.fn(verify);
    const target = new MemoryTarget("main", "single-validation");
    const read = vi.spyOn(target, "read");
    const bytes = candidate(1);
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID, currentRevision: () => 1, verifier,
    });
    const saved = await coordinator.save({
      snapshotRevision: 1, commitId: "commit-1", candidate: bytes, target, expectedFingerprint: null,
    });
    expect(verifier).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
    expect(saved).toMatchObject({ acknowledged: true, dirty: false, lastSavedRevision: 1 });
    expect(saved.fingerprint).toMatchObject({
      ...verify(bytes),
      byteLength: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
  });

  it("still rejects an invalid candidate before opening a target for writing", async () => {
    const invalid = new Error("Invalid archive");
    const verifier = vi.fn(() => { throw invalid; });
    const target = new MemoryTarget("main", "invalid-candidate");
    const read = vi.spyOn(target, "read");
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID, currentRevision: () => 1, verifier,
    });
    await expect(coordinator.save({
      snapshotRevision: 1, commitId: "commit-1", candidate: candidate(1), target, expectedFingerprint: null,
    })).rejects.toMatchObject({ code: "SAVE_CANDIDATE_INVALID", stage: "candidate-verify", cause: invalid });
    expect(verifier).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(target.writes).toBe(0);
    expect(coordinator.dirty).toBe(true);
  });

  it("isolates the candidate from a verifier and target that mutate their inputs", async () => {
    const original = candidate(1);
    const expected = Uint8Array.from(original);
    const verifier = vi.fn((bytes: Uint8Array) => {
      const identity = verify(bytes);
      bytes.fill(0);
      return identity;
    });
    const target = new MemoryTarget("main", "mutating-callbacks");
    const write = target.write.bind(target);
    target.write = async (bytes) => {
      await write(bytes);
      bytes.fill(255);
    };
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID, currentRevision: () => 1, verifier,
    });
    const saved = await coordinator.save({
      snapshotRevision: 1, commitId: "commit-1", candidate: original, target, expectedFingerprint: null,
    });
    expect(verifier).toHaveBeenCalledOnce();
    expect(saved.acknowledged).toBe(true);
    expect(saved.fingerprint.sha256).toBe(createHash("sha256").update(expected).digest("hex"));
    expect([...original]).toEqual([...expected]);
    expect([...target.bytes!]).toEqual([...expected]);
  });

  it.each(["ArrayBuffer", "SharedArrayBuffer"] as const)(
    "owns an offset %s candidate and hashes only the exact readback view",
    async (bufferKind) => {
      const expected = candidate(1);
      const buffer = bufferKind === "ArrayBuffer"
        ? new ArrayBuffer(expected.length + 20)
        : new SharedArrayBuffer(expected.length + 20);
      const outer = new Uint8Array(buffer);
      outer.fill(200);
      outer.set(expected, 7);
      const input = outer.subarray(7, 7 + expected.length);
      const enteredVerifier = deferred();
      const verifyGate = deferred();
      const target = new MemoryTarget("main", `offset-${bufferKind}`);
      target.read = async () => {
        if (target.bytes === null) return null;
        const padded = new Uint8Array(target.bytes.length + 12);
        padded.fill(100);
        padded.set(target.bytes, 5);
        return { identity: target.identity, bytes: padded.subarray(5, 5 + target.bytes.length), lastModifiedHint: 1 };
      };
      const coordinator = new SaveCoordinator({
        projectId: PROJECT_ID, currentRevision: () => 1,
        verifier: async (bytes) => {
          enteredVerifier.resolve();
          await verifyGate.promise;
          return verify(bytes);
        },
      });
      const pending = coordinator.save({
        snapshotRevision: 1, commitId: "commit-1", candidate: input, target, expectedFingerprint: null,
      });
      await enteredVerifier.promise;
      outer.fill(0);
      verifyGate.resolve();
      const saved = await pending;
      expect(saved.acknowledged).toBe(true);
      expect(saved.fingerprint.byteLength).toBe(expected.length);
      expect(saved.fingerprint.sha256).toBe(createHash("sha256").update(expected).digest("hex"));
      expect([...target.bytes!]).toEqual([...expected]);
    },
  );

  it("keeps Dirty when an rN snapshot commits after editing to rM, then cleans only at rM", async () => {
    let currentRevision = 1;
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID,
      currentRevision: () => currentRevision,
      verifier: verify,
    });
    const target = new MemoryTarget("main", "main-a");
    const writeGate = deferred();
    target.beforeWrite = () => writeGate.promise;
    const firstSave = coordinator.save({
      snapshotRevision: 1,
      commitId: "commit-1",
      candidate: candidate(1),
      target,
      expectedFingerprint: null,
    });
    currentRevision = 2;
    writeGate.resolve();
    const first = await firstSave;
    expect(first).toMatchObject({ acknowledged: true, lastSavedRevision: 1, currentRevision: 2, dirty: true });
    expect(coordinator.dirty).toBe(true);

    target.beforeWrite = undefined;
    const second = await coordinator.save({
      snapshotRevision: 2,
      commitId: "commit-2",
      candidate: candidate(2),
      target,
      expectedFingerprint: first.fingerprint,
    });
    expect(second).toMatchObject({ lastSavedRevision: 2, currentRevision: 2, dirty: false });
    expect(coordinator.dirty).toBe(false);
  });

  it("uses strong pre-write CAS and accepts an mtime-only hint change", async () => {
    let currentRevision = 1;
    const target = new MemoryTarget("main", "main-cas", candidate(0));
    const expected = await fingerprintSaveTarget(target, verify) as TargetFingerprint;
    target.mtime += 10;
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID,
      currentRevision: () => currentRevision,
      verifier: verify,
      lastSavedRevision: 0,
      committedFingerprint: expected,
      boundTargetIdentity: target.identity,
    });
    const saved = await coordinator.save({
      snapshotRevision: 1,
      commitId: "commit-1",
      candidate: candidate(1),
      target,
      expectedFingerprint: expected,
    });
    expect(saved.acknowledged).toBe(true);

    currentRevision = 2;
    const beforeExternal = saved.fingerprint;
    target.externalReplace(candidate(99, "external"));
    await expectCode(() => coordinator.save({
      snapshotRevision: 2,
      commitId: "commit-2",
      candidate: candidate(2),
      target,
      expectedFingerprint: beforeExternal,
    }), "SAVE_TARGET_EXTERNALLY_MODIFIED");
    expect(coordinator.lastSavedRevision).toBe(1);
    expect(target.writes).toBe(1);
  });

  it.each(["foreign", "corrupted", "truncated"] as const)("rejects %s readback without a second decode or acknowledgement", async (kind) => {
    const target = new MemoryTarget("main", "main-race");
    target.afterWrite = (memory) => {
      const replacement = kind === "foreign" ? candidate(1, "forged-1") : candidate(1);
      if (kind === "corrupted") replacement[0] ^= 1;
      memory.externalReplace(kind === "truncated" ? replacement.subarray(1) : replacement);
    };
    const verifier = vi.fn(verify);
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID,
      currentRevision: () => 1,
      verifier,
    });
    await expectCode(() => coordinator.save({
      snapshotRevision: 1,
      commitId: "commit-1",
      candidate: candidate(1),
      target,
      expectedFingerprint: null,
    }), "SAVE_RACE_DETECTED");
    expect(verifier).toHaveBeenCalledOnce();
    expect(coordinator.lastSavedRevision).toBeNull();
    expect(coordinator.boundTargetIdentity).toBeNull();
    expect(coordinator.dirty).toBe(true);
  });

  it("prevents a slow older request from overwriting a newer committed request", async () => {
    const slowVerifier = deferred<void>();
    const verifier = async (bytes: Uint8Array): Promise<SaveCandidateIdentity> => {
      const identity = verify(bytes);
      if (identity.commitId === "slow") await slowVerifier.promise;
      return identity;
    };
    const target = new MemoryTarget("main", "main-late");
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID,
      currentRevision: () => 2,
      verifier,
    });
    const slow = coordinator.save({
      snapshotRevision: 1,
      commitId: "slow",
      candidate: candidate(1, "slow"),
      target,
      expectedFingerprint: null,
    });
    const fast = await coordinator.save({
      snapshotRevision: 2,
      commitId: "fast",
      candidate: candidate(2, "fast"),
      target,
      expectedFingerprint: null,
    });
    slowVerifier.resolve();
    await expectCode(() => slow, "SAVE_STALE_COMPLETION");
    expect(fast.fingerprint.commitId).toBe("fast");
    expect(verify(target.bytes!).commitId).toBe("fast");
    expect(target.writes).toBe(1);
  });

  it("tracks recovery separately and download fallback never acknowledges or binds", async () => {
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID,
      currentRevision: () => 1,
      verifier: verify,
    });
    const recovery = new MemoryTarget("recovery", "opfs-recovery");
    const recovered = await coordinator.save({
      snapshotRevision: 1,
      commitId: "commit-1",
      candidate: candidate(1),
      target: recovery,
      expectedFingerprint: null,
    });
    expect(recovered).toMatchObject({
      acknowledged: false,
      lastSavedRevision: null,
      lastRecoveryRevision: 1,
      dirty: true,
    });
    expect(coordinator.boundTargetIdentity).toBeNull();

    let downloaded: Uint8Array | null = null;
    const result = await coordinator.downloadCopy({
      snapshotRevision: 1,
      commitId: "commit-1",
      candidate: candidate(1),
      download: (bytes) => { downloaded = Uint8Array.from(bytes); },
    });
    expect(result).toMatchObject({ acknowledged: false, bound: false, dirty: true });
    expect(downloaded).not.toBeNull();
    expect(coordinator.lastSavedRevision).toBeNull();
    expect(coordinator.boundTargetIdentity).toBeNull();
  });

  it("maps permissions, locks and uncertain write outcomes to stable codes", async () => {
    for (const [name, code] of [
      ["NotAllowedError", "SAVE_PERMISSION_DENIED"],
      ["InvalidStateError", "SAVE_TARGET_LOCKED"],
      ["UnknownPlatformError", "SAVE_COMMIT_UNCERTAIN"],
    ] as const) {
      const target = new MemoryTarget("main", `fault-${name}`);
      target.writeFailure = Object.assign(new Error(name), { name });
      const coordinator = new SaveCoordinator({
        projectId: PROJECT_ID,
        currentRevision: () => 1,
        verifier: verify,
      });
      await expectCode(() => coordinator.save({
        snapshotRevision: 1,
        commitId: "commit-1",
        candidate: candidate(1),
        target,
        expectedFingerprint: null,
      }), code);
      expect(coordinator.lastSavedRevision).toBeNull();
    }
  });

  it.each([
    new Error("Readback failed after close"),
    Object.assign(new Error("An unclassified adapter read failed"), {
      name: "FileSystemSourceError", code: "FILE_READ_FAILED",
    }),
  ])("keeps an unreadable committed write uncertain and Dirty: %s", async (originalError) => {
    const target = new MemoryTarget("main", "unreadable-after-close");
    target.afterWrite = () => { target.readFailure = originalError; };
    const coordinator = new SaveCoordinator({
      projectId: PROJECT_ID, currentRevision: () => 1, verifier: verify,
    });
    const failure = await coordinator.save({
      snapshotRevision: 1,
      commitId: "commit-1",
      candidate: candidate(1),
      target,
      expectedFingerprint: null,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SaveCoordinatorError);
    expect(failure).toMatchObject({ code: "SAVE_COMMIT_UNCERTAIN", stage: "post-verify" });
    expect((failure as SaveCoordinatorError).cause).toBe(originalError);
    expect(target.writes).toBe(1);
    expect([...target.bytes!]).toEqual([...candidate(1)]);
    expect(coordinator.lastSavedRevision).toBeNull();
    expect(coordinator.boundTargetIdentity).toBeNull();
    expect(coordinator.dirty).toBe(true);
  });

  it("reconciles close-before-ack crashes by commitId/revision/hash without writing", async () => {
    const source = new SaveCoordinator({
      projectId: PROJECT_ID,
      currentRevision: () => 1,
      verifier: verify,
    });
    const target = new MemoryTarget("main", "restart-main");
    let pending!: PendingSaveRecord;
    const saved = await source.save({
      snapshotRevision: 1,
      commitId: "commit-1",
      candidate: candidate(1),
      target,
      expectedFingerprint: null,
      onPendingRecord: (record) => { pending = record; },
    });
    expect(saved.acknowledged).toBe(true);

    const restarted = new SaveCoordinator({
      projectId: PROJECT_ID,
      currentRevision: () => 1,
      verifier: verify,
    });
    const reconciled = await restarted.reconcileAfterRestart(target, pending);
    expect(reconciled).toMatchObject({ status: "committed", dirty: false });
    expect(restarted.lastSavedRevision).toBe(1);
    expect(target.writes).toBe(1);

    target.externalReplace(candidate(7, "third"));
    const uncertain = new SaveCoordinator({
      projectId: PROJECT_ID,
      currentRevision: () => 1,
      verifier: verify,
    });
    await expect(uncertain.reconcileAfterRestart(target, pending)).resolves.toMatchObject({
      status: "uncertain",
      dirty: true,
    });
  });
});

describe("advisory save preparation", () => {
  it("starts the optional preparation immediately without reading, writing, or acknowledging", async () => {
    const target = new MemoryTarget("main", "prepare");
    const prepared = deferred();
    const prepare = vi.fn(function (this: SaveTarget) {
      expect(this).toBe(target);
      return prepared.promise;
    });
    Object.assign(target, { prepare });
    const read = vi.spyOn(target, "read");
    const pending = prepareSaveTarget(target);
    expect(prepare).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
    expect(target.writes).toBe(0);
    prepared.resolve();
    await pending;
    expect(target.bytes).toBeNull();
  });

  it("supports targets without a preparation hook", async () => {
    const target = new MemoryTarget("recovery", "no-prepare");
    const read = vi.spyOn(target, "read");
    await expect(prepareSaveTarget(target)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(target.writes).toBe(0);
  });

  it.each([
    ["WRITE_PERMISSION_REQUIRED", "SAVE_PERMISSION_REQUIRED"],
    ["NAME_TAKEN", "SAVE_TARGET_EXISTS"],
  ])("retains %s and its original platform cause", async (adapterCode, saveCode) => {
    const original = new DOMException("User activation required", "SecurityError");
    const failure = Object.assign(new Error("Preparation failed", { cause: original }), {
      name: "FileSystemSourceError", code: adapterCode,
    });
    const target = Object.assign(new MemoryTarget("main", "failed-prepare"), {
      prepare: async () => { throw failure; },
    });
    const caught = await prepareSaveTarget(target).catch((error: unknown) => error);
    expect(caught).toMatchObject({ code: saveCode, stage: "precondition" });
    expect((caught as SaveCoordinatorError).cause).toBe(failure);
    expect(((caught as SaveCoordinatorError).cause as Error).cause).toBe(original);
    expect(target.writes).toBe(0);
  });

  it("still checks for external changes after successful preparation", async () => {
    const target = Object.assign(new MemoryTarget("main", "changed-after-prepare", candidate(0)), {
      prepare: async () => undefined,
    });
    const expected = await fingerprintSaveTarget(target, verify);
    await prepareSaveTarget(target);
    target.externalReplace(candidate(9, "external"));
    const coordinator = new SaveCoordinator({ projectId: PROJECT_ID, currentRevision: () => 1, verifier: verify });
    await expectCode(() => coordinator.save({
      snapshotRevision: 1, commitId: "commit-1", candidate: candidate(1), target, expectedFingerprint: expected,
    }), "SAVE_TARGET_EXTERNALLY_MODIFIED");
    expect(target.writes).toBe(0);
    expect(coordinator.dirty).toBe(true);
  });
});
