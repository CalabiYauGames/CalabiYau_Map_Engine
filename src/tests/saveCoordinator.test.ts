import { describe, expect, it } from "vitest";
import {
  fingerprintSaveTarget,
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

  it("detects a post-CAS third content and never acknowledges it", async () => {
    const target = new MemoryTarget("main", "main-race");
    target.afterWrite = (memory) => { memory.externalReplace(candidate(7, "racer")); };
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
    }), "SAVE_RACE_DETECTED");
    expect(coordinator.lastSavedRevision).toBeNull();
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
