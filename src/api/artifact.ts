/**
 * How a baked library load ended.
 *
 * The four libraries under `/artifacts` are offline bake products, so "not
 * published" is a supported configuration -- the viewer falls back to
 * placeholder boxes -- while "published but not what this build expects" is a
 * fault. The two need opposite advice, and collapsing both into `null`, as
 * these loaders used to, made the viewer tell a user who had just run the
 * baker to run the baker.
 */

import { ApiError } from "./contracts";

export type ArtifactFailure =
  /** Nothing is published at that URL: the offline bake has not been run. */
  | { kind: "absent"; detail: string }
  /** Something answered, but it is not the artifact this build can read. */
  | { kind: "invalid"; detail: string };

export interface ArtifactResult<T> {
  /** The library, or `null` when it could not be loaded. */
  value: T | null;
  /** Why it could not be loaded; `null` when it was. */
  failure: ArtifactFailure | null;
}

export function loaded<T>(value: T): ArtifactResult<T> {
  return { value, failure: null };
}

export function absent<T>(detail: string): ArtifactResult<T> {
  return { value: null, failure: { kind: "absent", detail } };
}

export function invalid<T>(detail: string): ArtifactResult<T> {
  return { value: null, failure: { kind: "invalid", detail } };
}

/** An abort is the caller cancelling, never a verdict about the artifact. */
export function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

/**
 * How the index files are fetched.
 *
 * A bake rewrites each index in place, at a URL that never changes, so the
 * browser's copy is only ever as good as its last revalidation -- and one
 * served without cache directives, as the old backend served these, is cached
 * heuristically and can be reused for hours without asking. An index from a
 * previous schema then outlives its own bake and the viewer rejects a library
 * that is perfectly good on disk. The payloads those indexes point at are
 * pinned to a digest, so they need no such care.
 */
export const REVALIDATE: RequestInit = { cache: "no-cache" };

/** The version an index claims, for a message that has to name it. */
function versionOf(index: unknown): string {
  const value = (index as { schemaVersion?: unknown } | null)?.schemaVersion;
  return typeof value === "number" ? String(value) : "缺失";
}

/**
 * The message for an index this build cannot read.
 *
 * A version mismatch has two causes with opposite fixes: an index left behind
 * by an older bake, which re-running the baker corrects, and an index the
 * browser is still serving out of its own cache, which it does not. Naming the
 * version that actually arrived is what lets the reader tell the two apart.
 */
export function versionMismatch(subject: string, index: unknown, expected: number, target: string): string {
  return `${subject}索引版本为 ${versionOf(index)}，本版本需要 schemaVersion ${expected}`
    + `。若已重新烘焙，请强制刷新页面（Ctrl+F5）丢弃浏览器缓存的旧索引；否则请运行 python -m tools.map_baker ${target}`;
}

/**
 * Classify a thrown load failure.
 *
 * A 404 is the one outcome that means the bake was never published. Every
 * other one -- a mangled index, a payload that fails its digest, a decode the
 * browser refused -- is a fault whose detail has to reach the user, because no
 * amount of re-baking fixes a library that is already on disk.
 */
export function failureFrom<T>(error: unknown, subject: string): ArtifactResult<T> {
  if (error instanceof ApiError) {
    return error.status === 404
      ? absent(`${subject}未发布`)
      : invalid(`${subject}请求失败（HTTP ${error.status}）`);
  }
  // A fetch that never reached the server rejects with a bare TypeError, which
  // is the shape an offline page or a dead dev server takes.
  const reason = error instanceof Error && error.message ? error.message : "未知错误";
  return invalid(`${subject}读取失败（${reason}）`);
}
