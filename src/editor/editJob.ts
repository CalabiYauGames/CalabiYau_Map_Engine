// 中文：把大规模模型编辑分批执行，并保持单个撤销组。
import type { EditorModel } from "./model";

// 中文：超过该规模才分帧执行。
/** Jobs at or above this size are cooperatively split across main-thread turns. */
export const EDIT_JOB_STREAM_THRESHOLD = 50_000;
/** Keep editor work below one quarter of a 60 Hz frame by default. */
export const EDIT_JOB_TIME_BUDGET_MS = 4;
/** The clock is checked between batches, so each batch must stay deliberately small. */
export const EDIT_JOB_BATCH_UNITS = 256;
/** A hard cap prevents a stalled or low-resolution clock from creating a long task. */
export const EDIT_JOB_MAX_UNITS_PER_CHUNK = 4_096;

// 中文：任务状态。
export type EditJobStatus = "completed" | "cancelled" | "failed";

// 中文：一个已完成分块的进度信息。
export interface EditJobChunk {
  /** Zero-based chunk number. */
  index: number;
  /** Half-open range completed by this chunk. */
  start: number;
  end: number;
  processedUnits: number;
  totalUnits: number;
  elapsedMs: number;
  streamed: boolean;
}

interface EditJobResultBase {
  status: EditJobStatus;
  processedUnits: number;
  totalUnits: number;
  chunks: number;
  streamed: boolean;
  /** Interrupted jobs keep every fully completed chunk as one undoable command. */
  commitPolicy: "commit-partial";
}

// 中文：任务结果；取消或失败时仍保留已完成分块。
export type EditJobResult =
  | (EditJobResultBase & { status: "completed" })
  | (EditJobResultBase & { status: "cancelled"; reason: unknown })
  | (EditJobResultBase & { status: "failed"; error: unknown });

// 中文：任务请求：同步应用分块并可选发布进度。
export interface EditJobRequest {
  model: EditorModel;
  label: string;
  totalUnits: number;
  /**
   * Apply one bounded half-open range synchronously.
   *
   * The callback should finish or throw before returning; asynchronous model
   * writes would escape the job's undo group and are rejected at runtime.
   */
  applyChunk(start: number, end: number): void;
  signal?: AbortSignal;
  /**
   * Publish model changes completed in this chunk.
   *
   * This callback owns `model.drainDelta()` (normally through the editor
   * store). The runner deliberately never drains a delta itself: two consumers
   * would otherwise create a revision gap for incremental rendering.
   */
  publish?(chunk: EditJobChunk): void | Promise<void>;
}

// 中文：调度参数，测试可注入时钟与让出函数。
export interface EditJobRunnerOptions {
  streamThreshold?: number;
  timeBudgetMs?: number;
  batchUnits?: number;
  maxUnitsPerChunk?: number;
  now?: () => number;
  yieldControl?: () => void | Promise<void>;
}

function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function positiveFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number`);
  }
  return value;
}

function monotonicNow(): number {
  return globalThis.performance?.now() ?? Date.now();
}

// 中文：让出主线程，尽量等到下一帧绘制后再继续。
function yieldToMainThread(): Promise<void> {
  const requestFrame = globalThis.requestAnimationFrame;
  const pageVisible = typeof globalThis.document === "undefined"
    || globalThis.document.visibilityState === "visible";
  if (typeof requestFrame === "function" && pageVisible) {
    // A priority continuation can run again before the browser paints. Resume
    // just after the next paint so a streamed job starts at most one chunk per
    // visible frame and leaves the current frame to render its published delta.
    return new Promise((resolve) => {
      requestFrame(() => globalThis.setTimeout(resolve, 0));
    });
  }
  const scheduler = (globalThis as typeof globalThis & {
    scheduler?: { yield?: () => Promise<void> };
  }).scheduler;
  if (scheduler?.yield) return scheduler.yield();
  return new Promise((resolve) => globalThis.setTimeout(resolve, 0));
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object"
    && value !== null
    && "then" in value
    && typeof value.then === "function";
}

// 中文：协作式编辑任务运行器。
/**
 * Cooperatively execute large model edits without turning one gesture into
 * many undo commands.
 *
 * Cancellation and failures use partial-commit semantics: every fully
 * completed chunk remains applied, `endGroup()` commits it once, and the
 * result says why the remaining work stopped. This avoids an implicit
 * `undo()` accidentally crossing an oversized-history barrier or reverting an
 * unrelated command.
 */
export class EditJobRunner {
  readonly streamThreshold: number;
  readonly timeBudgetMs: number;
  readonly batchUnits: number;
  readonly maxUnitsPerChunk: number;

  private readonly now: () => number;
  private readonly yieldControl: () => void | Promise<void>;

  constructor(options: EditJobRunnerOptions = {}) {
    this.streamThreshold = nonNegativeInteger(
      options.streamThreshold ?? EDIT_JOB_STREAM_THRESHOLD,
      "Edit job stream threshold",
    );
    this.timeBudgetMs = positiveFinite(
      options.timeBudgetMs ?? EDIT_JOB_TIME_BUDGET_MS,
      "Edit job time budget",
    );
    this.batchUnits = positiveInteger(
      options.batchUnits ?? EDIT_JOB_BATCH_UNITS,
      "Edit job batch size",
    );
    this.maxUnitsPerChunk = positiveInteger(
      options.maxUnitsPerChunk ?? EDIT_JOB_MAX_UNITS_PER_CHUNK,
      "Edit job chunk cap",
    );
    this.now = options.now ?? monotonicNow;
    this.yieldControl = options.yieldControl ?? yieldToMainThread;
  }

  // 中文：执行任务；取消或失败时保留已完成分块。
  async run(request: EditJobRequest): Promise<EditJobResult> {
    const totalUnits = nonNegativeInteger(request.totalUnits, "Edit job total");
    const streamed = totalUnits >= this.streamThreshold && totalUnits > 0;
    let processedUnits = 0;
    let chunks = 0;
    let failure: unknown;
    let failed = false;
    let cancelled = false;
    let groupOpen = false;
    let unpublishedChunk: { start: number; startedAt: number } | null = null;

    const base = (): Omit<EditJobResultBase, "status"> => ({
      processedUnits,
      totalUnits,
      chunks,
      streamed,
      commitPolicy: "commit-partial",
    });

    if (totalUnits === 0) return { status: "completed", ...base() };
    if (request.signal?.aborted) {
      return { status: "cancelled", reason: request.signal.reason, ...base() };
    }

    const publish = async (start: number, startedAt: number): Promise<void> => {
      const chunk: EditJobChunk = {
        index: chunks,
        start,
        end: processedUnits,
        processedUnits,
        totalUnits,
        elapsedMs: Math.max(0, this.now() - startedAt),
        streamed,
      };
      chunks += 1;
      await request.publish?.(chunk);
    };

    try {
      request.model.beginGroup(request.label);
      groupOpen = true;

      if (!streamed) {
        const startedAt = this.now();
        unpublishedChunk = { start: 0, startedAt };
        const returned = request.applyChunk(0, totalUnits) as unknown;
        if (isPromiseLike(returned)) {
          throw new TypeError("Edit job applyChunk must be synchronous");
        }
        processedUnits = totalUnits;
        unpublishedChunk = null;
        await publish(0, startedAt);
      } else {
        while (processedUnits < totalUnits) {
          if (request.signal?.aborted) {
            cancelled = true;
            break;
          }

          const chunkStart = processedUnits;
          const startedAt = this.now();
          let chunkUnits = 0;
          unpublishedChunk = { start: chunkStart, startedAt };

          do {
            const end = Math.min(
              totalUnits,
              processedUnits + this.batchUnits,
              chunkStart + this.maxUnitsPerChunk,
            );
            const returned = request.applyChunk(processedUnits, end) as unknown;
            if (isPromiseLike(returned)) {
              throw new TypeError("Edit job applyChunk must be synchronous");
            }
            chunkUnits += end - processedUnits;
            processedUnits = end;
          } while (
            processedUnits < totalUnits
            && !request.signal?.aborted
            && chunkUnits < this.maxUnitsPerChunk
            && this.now() - startedAt < this.timeBudgetMs
          );

          unpublishedChunk = null;
          await publish(chunkStart, startedAt);
          if (processedUnits >= totalUnits) break;
          if (request.signal?.aborted) {
            cancelled = true;
            break;
          }
          await this.yieldControl();
        }
      }
    } catch (error) {
      failed = true;
      failure = error;
      // `applyChunk` may have completed model transactions before a later
      // calculation failed. Give the publisher one chance to drain those
      // revisions before the partial group is committed.
      if (unpublishedChunk !== null && request.publish) {
        const pending = unpublishedChunk;
        unpublishedChunk = null;
        try {
          await publish(pending.start, pending.startedAt);
        } catch (publishError) {
          failure = new AggregateError(
            [failure, publishError],
            "Edit job and interrupted-chunk publish both failed",
          );
        }
      }
    } finally {
      if (groupOpen) {
        try {
          request.model.endGroup();
        } catch (closeError) {
          failure = failed
            ? new AggregateError([failure, closeError], "Edit job and undo-group close both failed")
            : closeError;
          failed = true;
        }
      }
    }

    if (failed) return { status: "failed", error: failure, ...base() };
    if (cancelled || request.signal?.aborted && processedUnits < totalUnits) {
      return { status: "cancelled", reason: request.signal?.reason, ...base() };
    }
    return { status: "completed", ...base() };
  }
}
