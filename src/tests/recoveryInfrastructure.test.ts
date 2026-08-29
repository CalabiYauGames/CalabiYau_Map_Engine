// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_PENDING_SAVE_JOURNAL_BYTES,
  PENDING_SAVE_JOURNAL_KEY,
  PendingSaveJournal,
  browserPendingSaveJournal,
} from "../project/pendingSaveJournal";
import { DEFAULT_CUGC_LIMITS } from "../project/cugc";
import {
  OPFS_RECOVERY_DIRECTORY,
  createOpfsRecoverySaveTarget,
  discoverOpfsRecoverySaveTarget,
  rebindOpfsRecoverySaveTarget,
  type OpfsDirectoryHandleLike,
  type OpfsFileHandleLike,
  type OpfsFileLike,
  type OpfsRecoveryDependencies,
  type OpfsWritableLike,
} from "../project/opfsRecoveryTarget";
import {
  SaveCoordinator,
  type PendingSaveRecord,
  type SaveCandidateIdentity,
} from "../project/saveCoordinator";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const APP_SOURCE = readFileSync(resolve(process.cwd(), "src/App.tsx"), "utf8");

function record(overrides: Partial<PendingSaveRecord> = {}): PendingSaveRecord {
  return {
    kind: "main",
    targetIdentity: "main:target-one",
    projectId: "project-one",
    persistedRevision: 3,
    commitId: "commit-three",
    candidateByteLength: 120,
    candidateSha256: SHA_A,
    previousFingerprint: null,
    ...overrides,
  };
}

class MemoryFileHandle implements OpfsFileHandleLike {
  bytes: Uint8Array<ArrayBuffer> | null = null;
  modified = 0;
  reportedSize: number | null = null;
  arrayBufferReads = 0;

  async getFile(): Promise<OpfsFileLike> {
    if (this.bytes === null) throw new DOMException("Missing file", "NotFoundError");
    const snapshot = Uint8Array.from(this.bytes);
    return {
      size: this.reportedSize ?? snapshot.byteLength,
      lastModified: this.modified,
      arrayBuffer: async () => {
        this.arrayBufferReads += 1;
        return Uint8Array.from(snapshot).buffer;
      },
    };
  }

  async createWritable(): Promise<OpfsWritableLike> {
    let pending = new Uint8Array(0);
    return {
      write: async (data) => { pending = Uint8Array.from(data); },
      close: async () => {
        this.bytes = Uint8Array.from(pending);
        this.modified += 1;
      },
      abort: async () => { pending = new Uint8Array(0); },
    };
  }
}

class MemoryDirectory implements OpfsDirectoryHandleLike {
  readonly directories = new Map<string, MemoryDirectory>();
  readonly files = new Map<string, MemoryFileHandle>();
  onMissingFileRead?: (name: string) => MemoryFileHandle | null;

  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<MemoryDirectory> {
    const existing = this.directories.get(name);
    if (existing) return existing;
    if (!options?.create) throw new DOMException("Missing directory", "NotFoundError");
    const created = new MemoryDirectory();
    this.directories.set(name, created);
    return created;
  }

  async getFileHandle(name: string, options?: { create?: boolean }): Promise<MemoryFileHandle> {
    const existing = this.files.get(name);
    if (existing) return existing;
    if (!options?.create) {
      const supplied = this.onMissingFileRead?.(name) ?? null;
      if (supplied) {
        this.files.set(name, supplied);
        return supplied;
      }
    }
    if (!options?.create) throw new DOMException("Missing file", "NotFoundError");
    const created = new MemoryFileHandle();
    this.files.set(name, created);
    return created;
  }
}

function memoryOpfs(): { root: MemoryDirectory; dependencies: OpfsRecoveryDependencies } {
  const root = new MemoryDirectory();
  return { root, dependencies: { getDirectory: async () => root } };
}

function candidate(identity: SaveCandidateIdentity, secret: string): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ ...identity, secret }));
}

function verifyCandidate(bytes: Uint8Array): SaveCandidateIdentity {
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as SaveCandidateIdentity;
  return {
    projectId: parsed.projectId,
    persistedRevision: parsed.persistedRevision,
    commitId: parsed.commitId,
  };
}

describe("pending save restart journal", () => {
  beforeEach(() => localStorage.clear());

  it("round-trips strict metadata across instances and isolates project/target pairs", () => {
    const first = browserPendingSaveJournal();
    expect(first).not.toBeNull();
    first!.write(record());
    first!.write(record({ targetIdentity: "main:target-two", candidateSha256: SHA_B }));
    first!.write(record({ projectId: "project-two", targetIdentity: "main:target-one" }));

    const restarted = new PendingSaveJournal(localStorage);
    expect(restarted.read("project-one", "main:target-one")).toEqual(record());
    expect(restarted.list("project-one").map((item) => item.targetIdentity)).toEqual([
      "main:target-one",
      "main:target-two",
    ]);
    restarted.clear("project-one", "main:target-one");
    expect(restarted.read("project-one", "main:target-one")).toBeNull();
    expect(restarted.read("project-two", "main:target-one")).not.toBeNull();
    restarted.clearProject("project-one");
    expect(restarted.list("project-one")).toEqual([]);
    expect(restarted.list("project-two")).toHaveLength(1);
    restarted.clearAll();
    expect(localStorage.getItem(PENDING_SAVE_JOURNAL_KEY)).toBeNull();
  });

  it("rejects candidate payload fields and discards corrupt or over-quota storage", () => {
    const journal = new PendingSaveJournal(localStorage);
    const contaminated = { ...record(), candidate: "CUGC_PLAINTEXT_MUST_NOT_PERSIST" };
    expect(() => journal.write(contaminated as unknown as PendingSaveRecord)).toThrow(TypeError);
    expect(localStorage.getItem(PENDING_SAVE_JOURNAL_KEY)).toBeNull();

    localStorage.setItem(PENDING_SAVE_JOURNAL_KEY, JSON.stringify({
      version: 1,
      records: [{ ...record(), unexpected: true }],
    }));
    expect(journal.read("project-one", "main:target-one")).toBeNull();
    expect(localStorage.getItem(PENDING_SAVE_JOURNAL_KEY)).toBeNull();

    localStorage.setItem(PENDING_SAVE_JOURNAL_KEY, "x".repeat(MAX_PENDING_SAVE_JOURNAL_BYTES + 1));
    expect(journal.list("project-one")).toEqual([]);
    expect(localStorage.getItem(PENDING_SAVE_JOURNAL_KEY)).toBeNull();
  });

  it("requires a previous fingerprint to belong to the same project and target", () => {
    const journal = new PendingSaveJournal(localStorage);
    const previous = {
      identity: "another-target",
      byteLength: 100,
      lastModifiedHint: null,
      sha256: SHA_B,
      projectId: "project-one",
      persistedRevision: 2,
      commitId: "commit-two",
    };
    expect(() => journal.write(record({ previousFingerprint: previous }))).toThrow(TypeError);
  });
});

describe("OPFS recovery SaveTarget", () => {
  beforeEach(() => localStorage.clear());

  it("uses a stable isolated recovery identity and copies reads and writes", async () => {
    const opfs = memoryOpfs();
    const first = await createOpfsRecoverySaveTarget("project-one", "main:target-one", opfs.dependencies);
    const reopened = await createOpfsRecoverySaveTarget("project-one", "main:target-one", opfs.dependencies);
    const isolated = await createOpfsRecoverySaveTarget("project-one", "main:target-two", opfs.dependencies);
    expect(first).not.toBeNull();
    expect(first!.kind).toBe("recovery");
    expect(first!.identity).toBe(reopened!.identity);
    expect(first!.identity).not.toBe(isolated!.identity);
    expect(opfs.root.directories.has(OPFS_RECOVERY_DIRECTORY)).toBe(true);
    await expect(first!.read()).resolves.toBeNull();

    const source = Uint8Array.of(1, 2, 3);
    await first!.write(source);
    source.fill(0);
    const snapshot = await reopened!.read();
    expect([...snapshot!.bytes]).toEqual([1, 2, 3]);
    snapshot!.bytes.fill(9);
    expect([...(await first!.read())!.bytes]).toEqual([1, 2, 3]);
    await expect(isolated!.read()).resolves.toBeNull();
  });

  it("returns null when OPFS capability discovery or setup is unavailable", async () => {
    await expect(createOpfsRecoverySaveTarget("project-one", "main:target", { getDirectory: undefined }))
      .resolves.toBeNull();
    await expect(createOpfsRecoverySaveTarget("project-one", "main:target", {
      getDirectory: async () => { throw new DOMException("blocked", "SecurityError"); },
    })).resolves.toBeNull();
  });

  it("rejects an oversized OPFS candidate before reading its bytes", async () => {
    const opfs = memoryOpfs();
    const target = await createOpfsRecoverySaveTarget("project-one", "main:oversized", opfs.dependencies);
    await target!.write(Uint8Array.of(1));
    const recoveryDirectory = opfs.root.directories.get(OPFS_RECOVERY_DIRECTORY)!;
    const handle = [...recoveryDirectory.files.values()][0];
    handle.reportedSize = DEFAULT_CUGC_LIMITS.maxInputBytes + 1;

    await expect(target!.read()).rejects.toThrow(/input byte quota/);
    expect(handle.arrayBufferReads).toBe(0);
  });

  it("supports save journal, restart reconciliation, and explicit clear without storing candidate bytes", async () => {
    const opfs = memoryOpfs();
    const target = await createOpfsRecoverySaveTarget("project-one", "main:world", opfs.dependencies);
    const journal = new PendingSaveJournal(localStorage);
    const identity: SaveCandidateIdentity = {
      projectId: "project-one",
      persistedRevision: 3,
      commitId: "commit-three",
    };
    const secret = "RECOVERY_CANDIDATE_BYTES_ONLY_IN_OPFS";
    const bytes = candidate(identity, secret);
    const coordinator = new SaveCoordinator({
      projectId: identity.projectId,
      currentRevision: () => identity.persistedRevision,
      verifier: verifyCandidate,
    });
    await coordinator.save({
      snapshotRevision: identity.persistedRevision,
      commitId: identity.commitId,
      candidate: bytes,
      target: target!,
      expectedFingerprint: null,
      onPendingRecord: (pending) => journal.write(pending),
    });
    expect(localStorage.getItem(PENDING_SAVE_JOURNAL_KEY)).not.toContain(secret);
    expect(new TextDecoder().decode((await target!.read())!.bytes)).toContain(secret);

    const reopenedTarget = await createOpfsRecoverySaveTarget("project-one", "main:world", opfs.dependencies);
    const restartedJournal = new PendingSaveJournal(localStorage);
    const pending = restartedJournal.read(identity.projectId, reopenedTarget!.identity);
    expect(pending).not.toBeNull();
    const restarted = new SaveCoordinator({
      projectId: identity.projectId,
      currentRevision: () => identity.persistedRevision,
      verifier: verifyCandidate,
    });
    await expect(restarted.reconcileAfterRestart(reopenedTarget!, pending!)).resolves.toMatchObject({
      status: "committed",
      dirty: true,
    });
    expect(restarted.lastRecoveryRevision).toBe(3);
    restartedJournal.clear(identity.projectId, reopenedTarget!.identity);
    expect(restartedJournal.read(identity.projectId, reopenedTarget!.identity)).toBeNull();
  });

  it("migrates a valid old-path recovery into a new-path slot and retains the old slot", async () => {
    const opfs = memoryOpfs();
    const oldTarget = await createOpfsRecoverySaveTarget("project-one", "main:old-path", opfs.dependencies);
    const identity: SaveCandidateIdentity = {
      projectId: "project-one",
      persistedRevision: 7,
      commitId: "commit-seven",
    };
    const bytes = candidate(identity, "old-path-recovery");
    await oldTarget!.write(bytes);

    const rebound = await rebindOpfsRecoverySaveTarget(
      identity.projectId,
      "main:new-path",
      oldTarget,
      { verifier: verifyCandidate, dependencies: opfs.dependencies },
    );
    expect(rebound.status).toBe("migrated");
    expect(rebound.target?.identity).not.toBe(oldTarget?.identity);
    expect(rebound.fingerprint).toMatchObject(identity);
    expect([...(await rebound.target!.read())!.bytes]).toEqual([...bytes]);
    expect([...(await oldTarget!.read())!.bytes]).toEqual([...bytes]);
  });

  it("keeps the old binding protected when a renamed destination has divergent recovery", async () => {
    const opfs = memoryOpfs();
    const oldTarget = await createOpfsRecoverySaveTarget("project-one", "main:old-path", opfs.dependencies);
    const newTarget = await createOpfsRecoverySaveTarget("project-one", "main:new-path", opfs.dependencies);
    const oldBytes = candidate({
      projectId: "project-one",
      persistedRevision: 4,
      commitId: "commit-four",
    }, "old-slot");
    const destinationBytes = candidate({
      projectId: "project-one",
      persistedRevision: 6,
      commitId: "commit-six",
    }, "destination-slot");
    await oldTarget!.write(oldBytes);
    await newTarget!.write(destinationBytes);

    const rebound = await rebindOpfsRecoverySaveTarget(
      "project-one",
      "main:new-path",
      oldTarget,
      { verifier: verifyCandidate, dependencies: opfs.dependencies },
    );
    expect(rebound.status).toBe("conflict");
    expect(rebound.target?.identity).toBe(oldTarget?.identity);
    expect(rebound.fingerprint).toMatchObject({ persistedRevision: 4, commitId: "commit-four" });
    expect(rebound.conflictingDestinationFingerprint).toMatchObject({
      persistedRevision: 6,
      commitId: "commit-six",
    });
    expect([...(await newTarget!.read())!.bytes]).toEqual([...destinationBytes]);
    expect([...(await oldTarget!.read())!.bytes]).toEqual([...oldBytes]);
  });

  it("switches to an already-present destination only when its candidate is identical", async () => {
    const opfs = memoryOpfs();
    const oldTarget = await createOpfsRecoverySaveTarget("project-one", "main:old-path", opfs.dependencies);
    const newTarget = await createOpfsRecoverySaveTarget("project-one", "main:new-path", opfs.dependencies);
    const bytes = candidate({
      projectId: "project-one",
      persistedRevision: 4,
      commitId: "commit-four",
    }, "same-candidate");
    await oldTarget!.write(bytes);
    await newTarget!.write(bytes);

    const rebound = await rebindOpfsRecoverySaveTarget(
      "project-one",
      "main:new-path",
      oldTarget,
      { verifier: verifyCandidate, dependencies: opfs.dependencies },
    );
    expect(rebound.status).toBe("destination-present");
    expect(rebound.target?.identity).toBe(newTarget?.identity);
    expect(rebound.fingerprint).toMatchObject({ persistedRevision: 4, commitId: "commit-four" });
  });

  it("retains the source when a divergent destination appears during migration CAS", async () => {
    const opfs = memoryOpfs();
    const oldTarget = await createOpfsRecoverySaveTarget("project-one", "main:old-path", opfs.dependencies);
    const oldBytes = candidate({
      projectId: "project-one",
      persistedRevision: 4,
      commitId: "commit-four",
    }, "old-slot");
    const racedBytes = candidate({
      projectId: "project-one",
      persistedRevision: 5,
      commitId: "commit-five",
    }, "raced-destination");
    await oldTarget!.write(oldBytes);
    const recoveryDirectory = opfs.root.directories.get(OPFS_RECOVERY_DIRECTORY)!;
    let destinationReads = 0;
    recoveryDirectory.onMissingFileRead = () => {
      destinationReads += 1;
      if (destinationReads !== 2) return null;
      const raced = new MemoryFileHandle();
      raced.bytes = Uint8Array.from(racedBytes);
      return raced;
    };

    const rebound = await rebindOpfsRecoverySaveTarget(
      "project-one",
      "main:new-path",
      oldTarget,
      { verifier: verifyCandidate, dependencies: opfs.dependencies },
    );
    expect(rebound.status).toBe("conflict");
    expect(rebound.target?.identity).toBe(oldTarget?.identity);
    expect(rebound.fingerprint).toMatchObject({ persistedRevision: 4, commitId: "commit-four" });
    expect(rebound.conflictingDestinationFingerprint).toMatchObject({
      persistedRevision: 5,
      commitId: "commit-five",
    });
  });

  it("rejects a foreign old-path recovery without creating content in the new slot", async () => {
    const opfs = memoryOpfs();
    const oldTarget = await createOpfsRecoverySaveTarget("project-one", "main:old-path", opfs.dependencies);
    await oldTarget!.write(candidate({
      projectId: "another-project",
      persistedRevision: 2,
      commitId: "foreign-commit",
    }, "foreign"));

    await expect(rebindOpfsRecoverySaveTarget(
      "project-one",
      "main:new-path",
      oldTarget,
      { verifier: verifyCandidate, dependencies: opfs.dependencies },
    )).rejects.toThrow("another project");
    const newTarget = await createOpfsRecoverySaveTarget("project-one", "main:new-path", opfs.dependencies);
    await expect(newTarget!.read()).resolves.toBeNull();
    expect(await oldTarget!.read()).not.toBeNull();
  });

  it("discovers only the exact validated draft recovery slot", async () => {
    const opfs = memoryOpfs();
    const target = await createOpfsRecoverySaveTarget("project-one", "main:intended", opfs.dependencies);
    const bytes = candidate({
      projectId: "project-one",
      persistedRevision: 5,
      commitId: "commit-five",
    }, "draft-recovery");
    await target!.write(bytes);

    const found = await discoverOpfsRecoverySaveTarget("project-one", "main:intended", {
      verifier: verifyCandidate,
      dependencies: opfs.dependencies,
    });
    expect(found.status).toBe("available");
    expect(found.target?.identity).toBe(target?.identity);
    expect(found.fingerprint).toMatchObject({
      projectId: "project-one",
      persistedRevision: 5,
      commitId: "commit-five",
    });
    expect([...found.candidate!]).toEqual([...bytes]);
    found.candidate!.fill(0);
    expect([...(await target!.read())!.bytes]).toEqual([...bytes]);

    const otherScope = await discoverOpfsRecoverySaveTarget("project-one", "main:other", {
      verifier: verifyCandidate,
      dependencies: opfs.dependencies,
    });
    expect(otherScope).toMatchObject({ status: "empty", target: null, candidate: null });
  });

  it("does not expose malformed or project-mismatched draft recovery", async () => {
    const opfs = memoryOpfs();
    const foreign = await createOpfsRecoverySaveTarget("project-one", "main:intended", opfs.dependencies);
    await foreign!.write(candidate({
      projectId: "another-project",
      persistedRevision: 8,
      commitId: "foreign-eight",
    }, "must-not-escape"));

    await expect(discoverOpfsRecoverySaveTarget("project-one", "main:intended", {
      verifier: verifyCandidate,
      dependencies: opfs.dependencies,
    })).resolves.toMatchObject({
      status: "project-mismatch",
      target: null,
      candidate: null,
      fingerprint: null,
    });

    await foreign!.write(new TextEncoder().encode("not-json"));
    await expect(discoverOpfsRecoverySaveTarget("project-one", "main:intended", {
      verifier: verifyCandidate,
      dependencies: opfs.dependencies,
    })).resolves.toMatchObject({
      status: "invalid",
      target: null,
      candidate: null,
      fingerprint: null,
    });
  });
});

describe("App autosave recovery policy", () => {
  const start = APP_SOURCE.indexOf("Autosave prefers the bound main CUGC");
  const end = APP_SOURCE.indexOf("The editor's keyboard", start);
  const autosave = APP_SOURCE.slice(start, end);

  it("prefers a writable main target and falls back to recovery", () => {
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(autosave).toContain("await writeAllowed(permissionId)");
    expect(autosave).toContain('saveEditsRef.current("overwrite"');
    expect(autosave).toContain('saveEditsRef.current("recovery"');
    expect(autosave.indexOf('saveEditsRef.current("overwrite"'))
      .toBeLessThan(autosave.indexOf('saveEditsRef.current("recovery"'));
    expect(autosave).toContain("!mainSaved");
  });

  it("does not rewrite a current or explicitly protected recovery slot", () => {
    expect(autosave).toContain(
      "session.coordinator.lastRecoveryRevision === authoringRevision(session)",
    );
    expect(autosave).toContain("session.recoveryProtected || recoveryCurrent");
    expect(autosave).toContain("&& !session.recoveryProtected");
    expect(APP_SOURCE).toContain("recoveryProtected: boolean");
    expect(APP_SOURCE).toContain("session.recoveryProtected = true");
    expect(APP_SOURCE).not.toContain("recoveryProtectedRevision");
  });

  it("rebinds recovery through the migration helper after the main CUGC path changes", () => {
    expect(APP_SOURCE).toContain("rebindOpfsRecoverySaveTarget(");
    expect(APP_SOURCE).toContain("session.recoveryTarget,");
    expect(APP_SOURCE).toContain("bindProjectRecoveryRef.current(session, session.model!.project.name)");
    expect(APP_SOURCE).not.toContain("createOpfsRecoverySaveTarget(");
    expect(APP_SOURCE).toContain('rebound.status === "conflict"');
  });

  it("protects equal-revision recovery when its verified content differs from the main checkpoint", () => {
    expect(APP_SOURCE).toContain("identity.persistedRevision === currentRevision");
    expect(APP_SOURCE).toContain("sameCugcFingerprintContent(session.expectedFingerprint, recoveryFingerprint)");
    expect(APP_SOURCE).toContain("session.recoveryProtected = !matchesMainCheckpoint");
  });

  it("discovers persisted draft recovery by project id and intended target identity", () => {
    expect(APP_SOURCE).toContain("projectId: session.coordinator.projectId");
    expect(APP_SOURCE).toContain("workspaceDraftProjectId(entry.origin)");
    expect(APP_SOURCE).toContain(
      "discoverOpfsRecoverySaveTarget(projectId, intendedTarget.identity",
    );
    const start = APP_SOURCE.indexOf("const restoreDraftRecovery");
    const end = APP_SOURCE.indexOf("Pick the last session back up", start);
    const restore = APP_SOURCE.slice(start, end);
    expect(restore).toContain("target: offer.intendedTarget");
    expect(restore).toContain("acknowledged: false");
    expect(restore).toContain("lastSavedRevision: null");
    expect(restore).toContain("session.recoveryTarget = offer.recoveryTarget");
    expect(APP_SOURCE).toContain('kind="recovery"');
  });
});
