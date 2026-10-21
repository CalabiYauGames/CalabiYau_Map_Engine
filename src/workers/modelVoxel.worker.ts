/// <reference lib="webworker" />
/**
 * Voxelizer worker: the model solve, off the main thread.
 *
 * The picture generator solves on the main thread because one pixel is one
 * cheap decision. A model is not: rasterizing a hundred thousand triangles into
 * a grid of two million voxels and then merging the result is comfortably a
 * second of work, and it happens again on every drag of every slider. Doing
 * that on the UI thread would freeze the dialog it is meant to be previewing.
 *
 * The model is sent once and kept here; a plan carries only the parameters. A
 * character model with textures is tens of megabytes of decoded pixels, and
 * cloning that per keystroke would cost more than the solve.
 */

// 中文：模型只发送一次并留在 Worker，之后仅传求解参数。

import { planModel, type ModelPlan, type ModelPlanRequest, type PlanSource } from "../tools/modelVoxel/planModel";

/** The model, held until it is replaced. */
interface ModelMessage {
  type: "model";
  id: number;
  source: PlanSource;
}

/** A plan, minus the model it is planning. */
interface PlanMessage {
  type: "plan";
  id: number;
  request: Omit<ModelPlanRequest, "source">;
}

type WorkerRequest = ModelMessage | PlanMessage;

let source: PlanSource | null = null;

function reply(id: number, plan: ModelPlan): void {
  // 中文：合并结果整体转移，避免上百万元素被结构化克隆。
  // Transferred rather than cloned: a merged model is a hundred thousand boxes
  // and the arrays are the whole message.
  self.postMessage({ type: "planned", id, plan }, [
    plan.mins.buffer,
    plan.sizes.buffer,
    plan.positions.buffer,
    plan.scales.buffer,
    plan.rotations.buffer,
    plan.oriented.buffer,
    plan.transformModes.buffer,
    plan.itemIds.buffer,
    plan.dyes.buffer,
    plan.rendered.buffer,
    plan.compact.buffer,
  ]);
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const message = event.data;
  try {
    if (message.type === "model") {
      source = message.source;
      self.postMessage({ type: "ready", id: message.id });
      return;
    }
    if (!source) throw new Error("还没有载入模型。");
    reply(message.id, planModel({ ...message.request, source }));
  } catch (error) {
    self.postMessage({ type: "error", id: message.id, message: error instanceof Error ? error.message : String(error) });
  }
};
