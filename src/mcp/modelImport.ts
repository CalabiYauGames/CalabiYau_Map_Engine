/**
 * Turning a model file into actors in the open map, driven over the bridge.
 *
 * The dialog does this with a file picker, a worker and a live preview; MCP has
 * neither a picker nor a preview, and a person is not there to confirm anything.
 * What is left is the same pipeline with the interactive parts replaced:
 *
 *   bytes -> File -> loadModelFiles -> worker plan -> NewActor[]
 *
 * Two things about that are not obvious.
 *
 * **The bytes arrive in pieces.** The bridge frame ceiling is 1 MiB, and a
 * building model is routinely larger than that, so the upload is a sequence of
 * `upload_model` calls that append into one buffer. The buffer is keyed by an id
 * the caller chose, so a retry after a timeout appends nothing twice.
 *
 * **Planning and placing are separate requests.** Rasterising a model is
 * seconds of work in a worker and it can exceed the bridge's own 30-second
 * request timeout. Keeping the plan in memory under the same id means a timeout
 * costs a second `plan_model` call, not another upload, and it also lets a
 * caller look at the block count before anything is written to the map.
 */

import type { ItemLookup } from "../api/loadItemCatalog";
import type { MapGrid } from "../data/mapGrid";
import { placedTransform, type NewActor } from "../editor/actors";
import { PLATE_ITEM_ID } from "../tools/imageMap/plate";
import type { PaintBlockSurface, ToneMapping } from "../tools/imageMap/paintFormula";
import {
  makeModelPaintCandidate,
  modelBlockItemIds,
  verifiedModelBlockCapability,
  type ModelPaintCandidate,
} from "../tools/modelVoxel/blockCapabilities";
import { CENTIMETRES_PER_CELL, CUBE_ITEM_ID, gridCellFor, type Vec3 } from "../tools/modelVoxel/cube";
import { loadModelFiles, MODEL_EXTENSIONS, type LoadedModel } from "../tools/modelVoxel/loadModel";
import { ModelVoxelWorkerClient } from "../tools/modelVoxel/planInWorker";
import {
  ACTOR_WARNING_THRESHOLD,
  checkModelBounds,
  MAX_RESOLUTION,
  orientedModelCounts,
  type GenerationMode,
  type ModelPlan,
  type ModelPlanRequest,
} from "../tools/modelVoxel/planModel";

// 中文：模型文件经桥接导入当前地图——分片上传、Worker 解算、再一次性落图。

/**
 * Raw bytes per `upload_model` call.
 *
 * Base64 costs a third again, and the frame also carries the JSON envelope, so
 * 640 KiB becomes about 854 KiB on the wire: under the 1 MiB ceiling with room
 * for the id, the name and the offset.
 */
export const MODEL_UPLOAD_CHUNK_BYTES = 640 * 1024;

/** A model bigger than this is a mistake, not a building. */
export const MODEL_UPLOAD_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Concurrent partial uploads one browser keeps; the oldest is dropped.
 *
 * An entry holds the model bytes *and* its plan until it is applied, because a
 * retry with different options has to re-solve and there is nothing to re-solve
 * from once the bytes are gone. Three keeps that bounded without letting one
 * forgotten upload evict the one being worked on.
 */
export const MAX_MODEL_UPLOADS = 3;

/** How long a finished plan waits for `apply_model` before it is released. */
export const MODEL_PLAN_TTL_MS = 10 * 60 * 1000;

/**
 * Voxels along the model's up axis when the caller does not say.
 *
 * For the two cubic modes this is also the finished height in cells: every
 * ordinary block is at least one cell, so a model 16 voxels tall is 16 cells
 * tall and there is no separate "size" knob to set. Detail finer than a cell
 * comes from item 7 plates, not from smaller cubes.
 */
export const DEFAULT_MODEL_RESOLUTION = 16;

export type ModelImportCode =
  | "INVALID_PARAMS"
  | "MODEL_UPLOAD_UNKNOWN"
  | "MODEL_UPLOAD_INCOMPLETE"
  | "MODEL_UPLOAD_TOO_LARGE"
  | "MODEL_IMPORT_FAILED"
  | "MODEL_PLAN_UNKNOWN"
  | "MODEL_OUT_OF_BOUNDS"
  | "MODEL_ITEM_UNSUPPORTED";

export class ModelImportError extends Error {
  constructor(
    readonly code: ModelImportCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ModelImportError";
  }
}

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new ModelImportError("INVALID_PARAMS", message, details);
}

/* -------------------------------------------------------------------------- *
 * Upload buffer
 * -------------------------------------------------------------------------- */

interface UploadEntry {
  name: string;
  /** Declared total, or null while the caller has not said. */
  byteLength: number | null;
  chunks: Uint8Array[];
  received: number;
  touchedAt: number;
  /** A solved plan waiting for `apply_model`, with the snapshot it was solved against. */
  plan: RetainedPlan | null;
}

export interface RetainedPlan {
  plan: ModelPlan;
  mapSessionId: string;
  revision: number;
  origin: Vec3;
  /** The normalized options that produced this plan, so a retry can be recognised. */
  optionsKey: string;
}

export interface UploadProgress {
  upload_id: string;
  received: number;
  total: number | null;
  complete: boolean;
  /** The chunk size the caller should use, echoed so a client need not guess. */
  chunk_bytes: number;
}

function decodeBase64(value: string): Uint8Array {
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    invalid("data_base64 is not valid base64.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Decode one uploaded chunk; exported so the adapter needs no base64 of its own. */
export function decodeModelChunk(value: string): Uint8Array {
  return decodeBase64(value);
}

/**
 * Partial uploads, keyed by the id the caller chose.
 *
 * Keying by a caller-chosen id rather than by a server-issued token is what
 * makes a chunk idempotent: a retry that arrives after the first attempt was
 * already applied writes the same offset with the same bytes, so the buffer
 * ends up identical instead of doubled.
 */
export class ModelUploads {
  private readonly entries = new Map<string, UploadEntry>();

  private prune(now = Date.now()): void {
    for (const [id, entry] of this.entries) {
      if (now - entry.touchedAt > MODEL_PLAN_TTL_MS) this.entries.delete(id);
    }
    while (this.entries.size > MAX_MODEL_UPLOADS) {
      const oldest = [...this.entries].sort((left, right) => left[1].touchedAt - right[1].touchedAt)[0];
      if (!oldest) break;
      this.entries.delete(oldest[0]);
    }
  }

  /** Append one chunk, starting the upload when `uploadId` is absent. */
  append(uploadId: string | null, name: string | null, offset: number, bytes: Uint8Array, byteLength: number | null): UploadProgress {
    const now = Date.now();
    this.prune(now);
    let id = uploadId;
    let entry: UploadEntry;
    if (id === null) {
      if (!name) invalid("name is required on the first chunk.");
      const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
      if (!(MODEL_EXTENSIONS as readonly string[]).includes(extension)) {
        invalid(`name must end in one of: ${MODEL_EXTENSIONS.join(", ")}.`, { name });
      }
      if (byteLength !== null && (byteLength <= 0 || byteLength > MODEL_UPLOAD_MAX_BYTES)) {
        throw new ModelImportError("MODEL_UPLOAD_TOO_LARGE", `byte_length must be 1..${MODEL_UPLOAD_MAX_BYTES}.`, { byte_length: byteLength });
      }
      id = `upload-${now.toString(36)}-${Math.floor(Math.random() * 0xffffff).toString(36)}`;
      entry = { name, byteLength, chunks: [], received: 0, touchedAt: now, plan: null };
      this.entries.set(id, entry);
    } else {
      const found = this.entries.get(id);
      if (!found) throw new ModelImportError("MODEL_UPLOAD_UNKNOWN", `Unknown upload: ${id}. Start again without upload_id.`, { upload_id: id });
      entry = found;
      if (name !== null && name !== entry.name) invalid("name cannot change mid-upload.", { name, expected: entry.name });
      if (byteLength !== null) {
        if (entry.byteLength !== null && entry.byteLength !== byteLength) {
          invalid("byte_length cannot change mid-upload.", { byte_length: byteLength, expected: entry.byteLength });
        }
        entry.byteLength = byteLength;
      }
    }
    if (entry.plan !== null) invalid("This upload already produced a plan; apply it or start a new upload.", { upload_id: id });
    const progress = (): UploadProgress => ({
      upload_id: id as string,
      received: entry.received,
      total: entry.byteLength,
      complete: entry.byteLength !== null && entry.received === entry.byteLength,
      chunk_bytes: MODEL_UPLOAD_CHUNK_BYTES,
    });
    // A retry after a lost response replays a chunk that already landed. That
    // is not an error and must not double the bytes: answer with the progress
    // the first attempt would have produced.
    if (offset < entry.received && offset + bytes.length <= entry.received) return progress();
    if (offset !== entry.received) {
      invalid("offset must equal the bytes already received; chunks cannot be reordered or partially overlap.", {
        offset,
        received: entry.received,
      });
    }
    if (entry.received + bytes.length > MODEL_UPLOAD_MAX_BYTES) {
      throw new ModelImportError("MODEL_UPLOAD_TOO_LARGE", `The model exceeds ${MODEL_UPLOAD_MAX_BYTES} bytes.`, { upload_id: id });
    }
    if (entry.byteLength !== null && entry.received + bytes.length > entry.byteLength) {
      invalid("This chunk runs past byte_length.", { received: entry.received, chunk: bytes.length, byte_length: entry.byteLength });
    }
    entry.chunks.push(bytes);
    entry.received += bytes.length;
    entry.touchedAt = now;
    return progress();
  }

  /** The whole file, or a refusal naming what is still missing. */
  bytes(uploadId: string): { name: string; bytes: Uint8Array; entry: UploadEntry } {
    const entry = this.entries.get(uploadId);
    if (!entry) throw new ModelImportError("MODEL_UPLOAD_UNKNOWN", `Unknown upload: ${uploadId}.`, { upload_id: uploadId });
    if (entry.byteLength === null || entry.received !== entry.byteLength) {
      throw new ModelImportError("MODEL_UPLOAD_INCOMPLETE", "The upload is not complete yet.", {
        upload_id: uploadId,
        received: entry.received,
        total: entry.byteLength,
      });
    }
    const bytes = new Uint8Array(entry.received);
    let at = 0;
    for (const chunk of entry.chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    return { name: entry.name, bytes, entry };
  }

  /** Attach a solved plan so a retried `plan_model` answers instead of re-solving. */
  retain(uploadId: string, retained: RetainedPlan): void {
    const entry = this.entries.get(uploadId);
    if (!entry) throw new ModelImportError("MODEL_UPLOAD_UNKNOWN", `Unknown upload: ${uploadId}.`, { upload_id: uploadId });
    entry.plan = retained;
    entry.touchedAt = Date.now();
  }

  /**
   * The plan already solved for these exact options, if there is one.
   *
   * This is what makes `plan_model` safe to repeat: a solve can outlast the
   * bridge's request timeout, and the retry that follows should answer with the
   * finished plan rather than start a second one. Different options are a
   * different question, so they fall through to a fresh solve.
   */
  planIfAny(uploadId: string, optionsKey: string): RetainedPlan | null {
    const retained = this.entries.get(uploadId)?.plan ?? null;
    return retained && retained.optionsKey === optionsKey ? retained : null;
  }

  plan(uploadId: string): RetainedPlan {
    const entry = this.entries.get(uploadId);
    const retained = entry?.plan ?? null;
    if (!entry || !retained) {
      throw new ModelImportError("MODEL_PLAN_UNKNOWN", `No plan for upload ${uploadId}; call plan_model first.`, { upload_id: uploadId });
    }
    return retained;
  }

  /** Drop everything held for one id, whether it is bytes or a plan. */
  release(uploadId: string): boolean {
    return this.entries.delete(uploadId);
  }

  /** Ids still held, oldest first, for a caller that lost track of one. */
  ids(): string[] {
    this.prune();
    return [...this.entries].sort((left, right) => left[1].touchedAt - right[1].touchedAt).map(([id]) => id);
  }
}

/* -------------------------------------------------------------------------- *
 * Options
 * -------------------------------------------------------------------------- */

/** Everything a caller may say about how a model becomes blocks. */
export interface ModelImportOptions {
  origin: Vec3;
  mode: GenerationMode;
  /** Voxels along the model's up axis, or null to use the file's own resolution. */
  resolution: number | null;
  /** Exact finished size on all three axes; `full-size` needs it and the others refuse it. */
  targetSize: Vec3 | null;
  upAxis: "auto" | "y" | "z";
  pitchTurns: number;
  yawTurns: number;
  mirror: boolean;
  itemIds: number[];
  colorLevels: number;
  solid: boolean;
  merge: boolean;
  maxSpan: number;
  mapping: ToneMapping;
  alphaThreshold: number;
  enhanceSurfaces: boolean;
  /** Whether item 7 may replace eligible surfaces with fitted plates. */
  plate: boolean;
}

function triple(value: unknown, name: string, minimum: number, maximum: number): Vec3 {
  if (!Array.isArray(value) || value.length !== 3
    || !value.every((axis) => typeof axis === "number" && Number.isFinite(axis)
      && axis >= minimum && axis <= maximum)) {
    invalid(`${name} must contain three numbers in ${minimum}..${maximum}.`);
  }
  return [value[0] as number, value[1] as number, value[2] as number];
}

function bool(value: unknown, name: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") invalid(`${name} must be a boolean.`);
  return value;
}

function count(value: unknown, name: string, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    invalid(`${name} must be an integer in ${minimum}..${maximum}.`);
  }
  return value;
}

const MODES: readonly GenerationMode[] = ["adaptive", "voxel", "full-size"];

/** Read the raw request into a complete option set, refusing anything else. */
export function modelImportOptions(raw: Record<string, unknown>): ModelImportOptions {
  if (raw.origin === undefined) invalid("origin is required: the min corner of the footprint, at the figure's feet.");
  const origin = triple(raw.origin, "origin", 0, 4096);
  const mode = raw.mode ?? "adaptive";
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) {
    invalid(`mode must be one of: ${MODES.join(", ")}.`);
  }
  const resolution = raw.resolution === undefined || raw.resolution === "native"
    ? (raw.resolution === "native" ? null : DEFAULT_MODEL_RESOLUTION)
    : count(raw.resolution, "resolution", 1, MAX_RESOLUTION, DEFAULT_MODEL_RESOLUTION);
  const upAxis = raw.up_axis ?? "auto";
  if (upAxis !== "auto" && upAxis !== "y" && upAxis !== "z") invalid("up_axis must be auto, y or z.");
  const mapping = raw.mapping ?? "clip";
  if (mapping !== "clip" && mapping !== "fit") invalid("mapping must be clip or fit.");
  const itemIds = raw.item_ids === undefined
    ? [CUBE_ITEM_ID]
    : (Array.isArray(raw.item_ids)
      ? raw.item_ids.map((id) => {
        if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0 || id > 0xffff) invalid("item_ids must be item ids.");
        return id;
      })
      : invalid("item_ids must be an array of item ids."));
  if (itemIds.length === 0) invalid("item_ids must name at least one block.");
  if (new Set(itemIds).size !== itemIds.length) invalid("item_ids must not repeat.");
  const targetSize = raw.target_size === undefined ? null : triple(raw.target_size, "target_size", 0.01, 4096);
  if (targetSize && mode !== "full-size") {
    invalid("target_size needs mode full-size: cubic voxels are one cell each, so the finished height is the resolution. Set resolution instead.", { mode });
  }
  if (!targetSize && mode === "full-size") {
    invalid("full-size needs target_size: it is the one mode that can stretch each axis independently.");
  }
  return {
    origin,
    mode: mode as GenerationMode,
    resolution,
    targetSize,
    upAxis: upAxis as "auto" | "y" | "z",
    pitchTurns: count(raw.pitch_turns, "pitch_turns", 0, 3, 0),
    yawTurns: count(raw.yaw_turns, "yaw_turns", 0, 3, 0),
    mirror: bool(raw.mirror, "mirror", false),
    itemIds,
    colorLevels: count(raw.color_levels, "color_levels", 0, 256, 0),
    solid: bool(raw.solid, "solid", false),
    merge: bool(raw.merge, "merge", true),
    maxSpan: count(raw.max_span, "max_span", 0, 4096, 0),
    mapping: mapping as ToneMapping,
    alphaThreshold: typeof raw.alpha_threshold === "number" && Number.isFinite(raw.alpha_threshold)
      ? raw.alpha_threshold
      : 0.5,
    enhanceSurfaces: bool(raw.enhance_surfaces, "enhance_surfaces", true),
    plate: bool(raw.plate, "plate", true),
  };
}

/* -------------------------------------------------------------------------- *
 * Palette
 * -------------------------------------------------------------------------- */

export interface PaletteInput {
  catalog: ItemLookup | null;
  surfaceOf(itemId: number): PaintBlockSurface;
}

/**
 * The blocks a model may be made of, checked against the catalog's own mode.
 *
 * A candidate is only usable when the item's measured geometry and its native
 * transform mode agree with what the planner assumes. The catalog is the
 * authority on the mode: an item whose actor class persists mode 1 would drop
 * any scale the planner wrote, so it is refused here rather than written and
 * silently lost on the next save.
 */
export function modelPalette(itemIds: readonly number[], input: PaletteInput): ModelPaintCandidate[] {
  const catalogMode = (itemId: number): number | null | undefined =>
    input.catalog ? input.catalog.byId.get(itemId)?.transformMode ?? null : undefined;
  const usable = modelBlockItemIds("ordinary");
  return itemIds.map((itemId) => {
    if (!usable.includes(itemId)) {
      throw new ModelImportError(
        "MODEL_ITEM_UNSUPPORTED",
        `Item ${itemId} has no measured model geometry; usable blocks: ${usable.join(", ")}.`,
        { item_id: itemId, usable_item_ids: usable },
      );
    }
    const candidate = makeModelPaintCandidate({ itemId, surface: input.surfaceOf(itemId) }, catalogMode(itemId));
    if (!candidate) {
      throw new ModelImportError(
        "MODEL_ITEM_UNSUPPORTED",
        `Item ${itemId} persists a transform mode this planner cannot write; check list_items' transform_mode.`,
        { item_id: itemId, catalog_mode: catalogMode(itemId) ?? null },
      );
    }
    return candidate;
  });
}

/** Item 7 as an adaptive-surface candidate, or null when the map cannot dye it. */
export function plateCandidate(input: PaletteInput): ModelPaintCandidate | null {
  if (input.catalog && !input.catalog.paintableItemIds.includes(PLATE_ITEM_ID)) return null;
  const catalogMode = input.catalog ? input.catalog.byId.get(PLATE_ITEM_ID)?.transformMode ?? null : undefined;
  const capability = verifiedModelBlockCapability(PLATE_ITEM_ID, catalogMode);
  if (!capability?.adaptiveSurface) return null;
  return { itemId: PLATE_ITEM_ID, surface: input.surfaceOf(PLATE_ITEM_ID), primitiveKind: "plate", transformMode: 2 };
}

/* -------------------------------------------------------------------------- *
 * Planning
 * -------------------------------------------------------------------------- */

/** Build the worker request from a loaded model and a complete option set. */
export function modelPlanRequest(
  model: LoadedModel,
  options: ModelImportOptions,
  input: PaletteInput,
  grid: MapGrid,
): ModelPlanRequest {
  const palette = modelPalette(options.itemIds, input);
  const plate = options.plate && options.mode !== "voxel" ? plateCandidate(input) : null;
  const upAxis = options.upAxis === "auto" ? model.upAxis : options.upAxis;
  // A voxel source knows the resolution that reproduces it block for block;
  // anything else has to be sampled, and the caller's number is the only answer.
  const resolution = options.resolution ?? model.nativeResolution ?? DEFAULT_MODEL_RESOLUTION;
  if (!Number.isInteger(resolution) || resolution < 1 || resolution > MAX_RESOLUTION) {
    throw new ModelImportError(
      "INVALID_PARAMS",
      `resolution must be 1..${MAX_RESOLUTION}; this file resolves to ${String(resolution)}.`,
      { resolution, native_resolution: model.nativeResolution },
    );
  }
  return {
    source: model.voxels
      ? { kind: "voxels", voxels: model.voxels }
      : { kind: "mesh", geometry: model.geometry!, materials: model.materials },
    orientation: {
      upAxis,
      pitchTurns: options.pitchTurns,
      yawTurns: options.yawTurns,
      mirror: options.mirror,
    },
    ...(options.targetSize
      ? { targetSize: { x: options.targetSize[0], y: options.targetSize[1], z: options.targetSize[2] } }
      // One voxel is one cell in both cubic modes, so the finished length of
      // the up axis is exactly the resolution.
      : { height: resolution }),
    resolution,
    origin: { x: options.origin[0], y: options.origin[1], z: options.origin[2] },
    palette,
    mapping: options.mapping,
    grid,
    solid: options.solid,
    generationMode: options.mode,
    enhanceAdaptiveSurfaces: options.enhanceSurfaces,
    ...(plate ? { plateCandidate: plate } : {}),
    merge: options.merge,
    maxSpan: options.maxSpan,
    levels: options.colorLevels,
    alphaThreshold: options.alphaThreshold,
  };
}

/** A plan reduced to what a caller needs to decide whether to apply it. */
export function planSummary(plan: ModelPlan): Record<string, unknown> {
  const bounds = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
  for (let block = 0; block < plan.blocks; block += 1) {
    for (let axis = 0; axis < 3; axis += 1) {
      bounds.min[axis] = Math.min(bounds.min[axis], plan.mins[block * 3 + axis]);
      bounds.max[axis] = Math.max(bounds.max[axis], plan.mins[block * 3 + axis] + plan.sizes[block * 3 + axis]);
    }
  }
  const empty = plan.blocks === 0;
  return {
    generation_mode: plan.generationMode,
    blocks: plan.blocks,
    span: { ...plan.span },
    counts: { ...plan.counts },
    voxel_size: plan.voxelSize,
    ...(plan.cellSize ? { cell_size: { ...plan.cellSize } } : {}),
    bounds_cells: empty ? null : {
      min: bounds.min.map((value) => Math.round(value * 1000) / 1000),
      max: bounds.max.map((value) => Math.round(value * 1000) / 1000),
    },
    stats: plan.stats,
    warning: plan.blocks > ACTOR_WARNING_THRESHOLD
      ? `This plan places ${plan.blocks} actors, past the ${ACTOR_WARNING_THRESHOLD} the editor stays comfortable with. Lower resolution or raise max_span.`
      : null,
  };
}

/**
 * One plan entry as one actor.
 *
 * The three modes are not interchangeable, and the plan already decided which
 * one each block needs: a compact record can only describe a unit cube on the
 * lattice, so a block that was merged or stretched has to keep its full
 * transform instead of being rounded back onto a cell.
 */
export function planActors(plan: ModelPlan): NewActor[] {
  const actors: NewActor[] = [];
  for (let block = 0; block < plan.blocks; block += 1) {
    const itemId = plan.itemIds[block];
    const mode = plan.transformModes[block];
    const color: [number, number, number] = [plan.dyes[block * 3], plan.dyes[block * 3 + 1], plan.dyes[block * 3 + 2]];
    const location: Vec3 = [
      plan.positions[block * 3] * CENTIMETRES_PER_CELL,
      plan.positions[block * 3 + 1] * CENTIMETRES_PER_CELL,
      plan.positions[block * 3 + 2] * CENTIMETRES_PER_CELL,
    ];
    const scale: Vec3 = [plan.scales[block * 3], plan.scales[block * 3 + 1], plan.scales[block * 3 + 2]];
    if (mode === 1) {
      const min: Vec3 = [plan.mins[block * 3], plan.mins[block * 3 + 1], plan.mins[block * 3 + 2]];
      const size: Vec3 = [plan.sizes[block * 3], plan.sizes[block * 3 + 1], plan.sizes[block * 3 + 2]];
      const cell = gridCellFor(min, size);
      if (!cell) throw new Error(`Block ${block} claims the compact mode but is not a unit cube on the lattice.`);
      actors.push({ itemId, actorId: 0, color, params: [], transform: placedTransform(1, cell, 0) });
      continue;
    }
    if (mode === 3) {
      const integer = scale.map((axis) => {
        if (!Number.isInteger(axis) || axis < 0 || axis > 0xff) {
          throw new Error(`Block ${block} needs an integer scale of 0..255 for mode 3 but has ${axis}.`);
        }
        return axis;
      }) as Vec3;
      actors.push({ itemId, actorId: 0, color, params: [], transform: { mode: 3, location, scale: integer } });
      continue;
    }
    if (mode !== 2) throw new Error(`Block ${block} has no valid native transform mode.`);
    actors.push({
      itemId,
      actorId: 0,
      color,
      params: [],
      transform: {
        mode: 2,
        location,
        scale,
        rotation: [plan.rotations[block * 3], plan.rotations[block * 3 + 1], plan.rotations[block * 3 + 2]],
      },
    });
  }
  return actors;
}

/* -------------------------------------------------------------------------- *
 * Import
 * -------------------------------------------------------------------------- */

export interface ImportDependencies {
  catalog: ItemLookup | null;
  surfaceOf(itemId: number): PaintBlockSurface;
  grid: MapGrid;
  /** Injected so tests can drive the pipeline without a real Worker. */
  workerFactory?: () => ModelVoxelWorkerClient;
}

export interface ImportedModel {
  plan: ModelPlan;
  summary: Record<string, unknown>;
}

/**
 * The box a request will fill, worked out without rasterising anything.
 *
 * `planModel` derives the same number from the oriented voxel counts; doing it
 * here first means an origin that cannot fit is refused before the worker is
 * even started. Full-size states its own answer, so it needs no arithmetic.
 */
export function expectedSpan(model: LoadedModel, request: ModelPlanRequest): { x: number; y: number; z: number } {
  if (request.targetSize) return { ...request.targetSize };
  const counts = orientedModelCounts(
    model.size,
    request.orientation,
    request.resolution,
  );
  const edge = (request.height ?? request.resolution) / request.resolution;
  return { x: counts.x * edge, y: counts.y * edge, z: counts.z * edge };
}

/**
 * Bytes to plan, end to end.
 *
 * The worker is created here and torn down in `finally`: a plan is a one-shot
 * answer, and keeping a worker alive between imports would pin the transferred
 * model buffers in the browser for as long as the tab lives.
 */
export async function planModelFile(
  name: string,
  bytes: Uint8Array,
  options: ModelImportOptions,
  dependencies: ImportDependencies,
): Promise<ImportedModel> {
  let model: LoadedModel;
  try {
    // A File is what the picker would have produced; the loader reads nothing
    // else, so the MCP path and the dialog share one parser.
    model = await loadModelFiles([new File([bytes as BlobPart], name)]);
  } catch (cause) {
    throw new ModelImportError(
      "MODEL_IMPORT_FAILED",
      cause instanceof Error ? cause.message : String(cause),
      { name, bytes: bytes.length },
    );
  }
  const request = modelPlanRequest(model, options, dependencies, dependencies.grid);
  // The span is knowable before solving: cubic voxels are one cell each, and
  // full-size states its own size. Checking here turns "does not fit" into an
  // immediate answer instead of several seconds of rasterising first.
  const expected = expectedSpan(model, request);
  const bounds = checkModelBounds(expected, request.origin, dependencies.grid);
  if (!bounds.ok) {
    throw new ModelImportError("MODEL_OUT_OF_BOUNDS", bounds.message, {
      span: expected,
      origin: options.origin,
      resolution: request.resolution,
    });
  }
  const client = dependencies.workerFactory?.() ?? new ModelVoxelWorkerClient();
  try {
    await client.sendModel(model);
    // sendModel transfers the geometry buffers into the worker, so the request
    // handed to plan must not carry them again: structured-cloning a detached
    // ArrayBuffer throws. The worker already owns the model at this point.
    const { source: _transferred, ...solve } = request;
    void _transferred;
    let plan: ModelPlan;
    try {
      plan = await client.plan(solve);
    } catch (cause) {
      // A solve failure is a statement about the request (too many actors, a
      // grid that grew past the voxel cap), so it belongs to the caller rather
      // than to the bridge's generic internal error.
      throw new ModelImportError(
        "MODEL_IMPORT_FAILED",
        cause instanceof Error ? cause.message : String(cause),
        { resolution: request.resolution, mode: options.mode, item_ids: options.itemIds },
      );
    }
    if (plan.blocks === 0) {
      throw new ModelImportError("MODEL_IMPORT_FAILED", "The model produced no blocks at this resolution.", {
        resolution: request.resolution,
        counts: { ...plan.counts },
      });
    }
    const placed = checkModelBounds(plan.span, request.origin, dependencies.grid);
    if (!placed.ok) {
      throw new ModelImportError("MODEL_OUT_OF_BOUNDS", placed.message, { span: { ...plan.span }, origin: options.origin });
    }
    return { plan, summary: planSummary(plan) };
  } finally {
    client.terminate();
  }
}
