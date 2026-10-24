// 中文：主线程侧对受保护编译 Worker 的封装，以及生成器/编辑器共用的请求类型。
import packUrl from "../generated/ugc.pack?url";
import { assembleKey } from "../generated/packKey";
import type { ImportedMap, MapLinks, SceneManifest } from "../api/contracts";
import type { LoadedScene } from "./loadScene";

export interface CompiledMap {
  importedMap: ImportedMap;
  loadedScene: LoadedScene;
  /** Exact original bytes, retained so the map can be re-saved unchanged. */
  sourceBytes: Uint8Array;
}

/** Grid blocks handed to the writer; parallel arrays, three values per block. */
export interface BlockBatch {
  kind: "blocks";
  cells: Uint16Array;
  colors: Float32Array;
  itemIds: Uint16Array;
  /** Compact rotation index shared by the batch: 0-3 for yaw 0/90/180/270. */
  rotation: number;
}

/**
 * Freely placed, uniformly scaled actors -- a picture finer than one block.
 *
 * Scale and rotation are shared because a picture is a regular grid of
 * identical tiles; only the centre and the colour differ per plate.
 */
export interface PlateBatch {
  kind: "plates";
  /** UE centimetre positions, three per plate. */
  positions: Float32Array;
  colors: Float32Array;
  itemIds: Uint16Array;
  /** UE scale applied to every plate. */
  scale: [number, number, number];
  /** UE rotation in degrees: pitch, yaw, roll. */
  rotation: [number, number, number];
}

// 中文：生成器输出的批次；不同记录模式可在同一次写入中混用。
export type ActorBatch = BlockBatch | PlateBatch | BoxBatch | OrientedBoxBatch | AxisAlignedBatch;

/**
 * Freely placed actors that each carry their own scale.
 *
 * What a voxel model produces: merging the grid into as few actors as possible
 * gives boxes of every size, so unlike a picture's tiles the scale cannot be
 * shared. Rotation still can -- a voxel grid is axis aligned.
 */
export interface BoxBatch {
  kind: "boxes";
  /** UE centimetre locations, three per actor. */
  positions: Float32Array;
  /** UE scale, three per actor. */
  scales: Float32Array;
  colors: Float32Array;
  itemIds: Uint16Array;
  /** UE rotation in degrees applied to every actor: pitch, yaw, roll. */
  rotation: [number, number, number];
}

export type ArchiveEnvelopeKind = "cugc" | "ugcp";

/**
 * Freely placed actors that each carry a complete free transform.
 *
 * Surface-fitting generators use this form because two adjacent primitives can
 * share neither scale nor orientation. `rotations` is parallel to `positions`
 * and `scales`, with one UE pitch/yaw/roll triple per actor.
 */
export interface OrientedBoxBatch {
  kind: "oriented-boxes";
  /** UE centimetre locations, three per actor. */
  positions: Float32Array;
  /** UE scale, three per actor. */
  scales: Float32Array;
  /** UE rotation in degrees, three per actor: pitch, yaw, roll. */
  rotations: Float32Array;
  colors: Float32Array;
  itemIds: Uint16Array;
}

/** Axis-aligned mode-3 actors with full float locations and byte scales. */
export interface AxisAlignedBatch {
  kind: "axis-aligned";
  /** UE centimetre locations, three per actor. */
  positions: Float32Array;
  /** Three uint8 scale components per actor. */
  scales: Uint8Array;
  colors: Float32Array;
  itemIds: Uint16Array;
}

/**
 * One actor's placement, mirroring the protected core's flat protocol.
 *
 * Mode 1 is the compact grid record; mode 2 stores a complete free transform;
 * mode 3 stores an axis-aligned volume with integer scale and no rotation.
 */
export type TransformSpec =
  | { mode: 1; cell: [number, number, number]; rotationIndex: number }
  | {
    mode: 2;
    /** Unreal centimetres. */
    location: [number, number, number];
    scale: [number, number, number];
    /** Unreal degrees: pitch, yaw, roll. */
    rotation: [number, number, number];
  }
  | {
    mode: 3;
    /** Unreal centimetres. */
    location: [number, number, number];
    /** Per-axis integer scale; every component must be in the uint8 range. */
    scale: [number, number, number];
  };

export interface ActorSpec {
  transform: TransformSpec;
  itemId: number;
  actorId?: number;
  /** Raw linear float32 RGB, or null for undyed white [1, 1, 1]. */
  color: [number, number, number] | null;
  /** The item's custom-property floats, which follow the dye in the record. */
  params?: number[];
  /**
   * The record's complete float32 words, without an implicit dye prefix.
   *
   * Reserved for native singleton settings actors whose leading fields are
   * serialized containers rather than RGB. It is mutually exclusive with
   * `color` and `params`.
   */
  rawParamBits?: number[];
}

/** A change to an actor the open file already has; omitted fields are kept. */
export interface ActorEditSpec {
  index: number;
  transform?: TransformSpec;
  itemId?: number;
  /** A fresh `Ord` for a record that had none, so a link can name it. */
  actorId?: number;
  /** Raw linear float32 RGB; omitted preserves the source words exactly. */
  color?: [number, number, number];
  /** Rewrites the item's custom properties, leaving the dye alone. */
  params?: number[];
  /** Rewrites the complete native float32 words; exclusive with color/params. */
  rawParamBits?: number[];
}

export interface MapHeaderPatch {
  gameMode?: number;
  mapName?: string;
  mapSize?: number;
  skyLevelNameIndex?: number;
  groundNameIndex?: number;
}

export interface EditPlan {
  deleted?: number[];
  edited?: ActorEditSpec[];
  added?: ActorSpec[];
  header?: MapHeaderPatch;
  /**
   * The complete relationship set the saved file should have.
   *
   * Omitted keeps the source's, which is what an edit that touches no linked
   * actor wants; supplied, it replaces them wholesale. The writer refuses any
   * entry naming an actor the file will not contain.
   */
  links?: MapLinks;
}

export interface BuiltMap {
  bytes: Uint8Array;
  actorCount: number;
  mapSize: number;
  gameMode: number;
  fileVersion: number;
  /** Only set for an append or an edit: what the source file already held. */
  sourceActorCount?: number;
  deletedCount?: number;
  editedCount?: number;
  addedCount?: number;
  /** Records an edit had to repair because their parameters were unloadable. */
  repairedCount?: number;
  /** Connected pairs and main-child groups the saved file carries. */
  pairCount?: number;
  groupCount?: number;
}

export interface BlankMapOptions {
  gameMode: number;
  mapSize: number;
  mapName: string;
  skyLevelNameIndex: number;
  groundNameIndex: number;
}

/**
 * The floats an actor's record carries after its dye, per ItemID.
 *
 * The game's own record is three dye floats plus one per entry in the item's
 * `CustomProperty` list, and it reads them back without a bounds check -- so a
 * writer that does not know this table cannot produce a record the game will
 * load correctly. `itemParamTable` in `api/loadItemCatalog` builds it.
 */
export type ItemParamTable = Record<number, number[]>;

interface WorkerReply {
  type: "compiled" | "built" | "archive-bytes" | "error";
  id: number;
  message?: string;
  importedMap?: ImportedMap;
  loadedScene?: { manifestUrl: string; manifest: SceneManifest; actors: ArrayBuffer; navmesh: ArrayBuffer | null };
  sourceBytes?: Uint8Array;
  written?: BuiltMap;
  archiveBytes?: Uint8Array;
}

let worker: Worker | null = null;
let sequence = 0;

function ensureWorker(): Worker {
  // 中文：惰性创建整个应用共用的编译 Worker。
  if (!worker) {
    worker = new Worker(new URL("../workers/ugcCompiler.worker.ts", import.meta.url), { type: "module" });
  }
  return worker;
}

/**
 * Post one request to the protected worker and await its matching reply.
 *
 * Replies are correlated by id rather than by a one-shot listener, because the
 * worker is shared: a build started while a compile is still running must not
 * resolve on the other's message.
 */
// 中文：共享 Worker 上的请求/响应按自增 id 配对，避免串包。
function request<T>(
  message: Record<string, unknown>,
  transfer: Transferable[],
  read: (reply: WorkerReply) => T,
  failure: string,
  signal?: AbortSignal,
): Promise<T> {
  const activeWorker = ensureWorker();
  const id = ++sequence;
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      activeWorker.removeEventListener("message", onMessage);
      signal?.removeEventListener("abort", onAbort);
    };
    const onMessage = (event: MessageEvent<WorkerReply>): void => {
      if (event.data.id !== id) return;
      cleanup();
      if (event.data.type === "error") {
        reject(new Error(event.data.message ?? failure));
        return;
      }
      resolve(read(event.data));
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException("Request cancelled", "AbortError"));
    };
    activeWorker.addEventListener("message", onMessage);
    signal?.addEventListener("abort", onAbort, { once: true });
    activeWorker.postMessage({ ...message, id, key: assembleKey(), packUrl }, transfer);
  });
}

/**
 * Compile a `.data` file into a renderable scene inside the protected worker.
 *
 * `fileBytes` is transferred to the worker, so the caller must not reuse it; the
 * exact bytes come back as `sourceBytes` for re-saving.
 */
// 中文：编译 .data；字节转移给 Worker，调用方不可复用。
export function compileMapFile(fileBytes: ArrayBuffer, displayName: string, signal?: AbortSignal): Promise<CompiledMap> {
  return request<CompiledMap>(
    { type: "compile", fileBytes, displayName },
    [fileBytes],
    (reply) => ({
      importedMap: reply.importedMap!,
      loadedScene: reply.loadedScene!,
      sourceBytes: reply.sourceBytes!,
    }),
    "地图编译失败",
    signal,
  );
}

/** Every typed array a batch owns, in the order the writer will read them. */
function batchBuffers(batch: ActorBatch): ArrayBufferLike[] {
  if (batch.kind === "blocks") return [batch.cells.buffer, batch.colors.buffer, batch.itemIds.buffer];
  if (batch.kind === "plates") return [batch.positions.buffer, batch.colors.buffer, batch.itemIds.buffer];
  if (batch.kind === "oriented-boxes") {
    return [batch.positions.buffer, batch.scales.buffer, batch.rotations.buffer, batch.colors.buffer, batch.itemIds.buffer];
  }
  if (batch.kind === "axis-aligned") {
    return [batch.positions.buffer, batch.scales.buffer, batch.colors.buffer, batch.itemIds.buffer];
  }
  return [batch.positions.buffer, batch.scales.buffer, batch.colors.buffer, batch.itemIds.buffer];
}

/**
 * Write a `.data` file holding `batch`, inside the same protected worker.
 *
 * With `sourceBytes` the actors are spliced into that file and everything else
 * about it is preserved byte for byte; without, a fresh map is written from
 * `blankOptions`. A list of batches is written back to back, which is how a
 * generator mixes compact grid records with freely scaled ones. The batches'
 * typed arrays are transferred, so a caller that still needs them must copy
 * first.
 *
 * `itemParams` is what tells the writer how long each item's parameter array
 * has to be; without it every record gets the bare dye, which is right for the
 * ordinary building blocks a generator uses and short for a prefab.
 */
// 中文：写入新地图，或把批次追写进已有文件。
export function buildMapFile(
  batch: ActorBatch | ActorBatch[],
  target: ({ sourceBytes: ArrayBuffer } | { blankOptions: BlankMapOptions }) & { itemParams?: ItemParamTable },
  signal?: AbortSignal,
): Promise<BuiltMap> {
  const source = "sourceBytes" in target ? target.sourceBytes : undefined;
  const buffers = (Array.isArray(batch) ? batch : [batch]).flatMap(batchBuffers);
  return request<BuiltMap>(
    {
      type: "build",
      target: source ? "append" : "blank",
      batch,
      sourceBytes: source,
      blankOptions: "blankOptions" in target ? target.blankOptions : undefined,
      itemParams: target.itemParams,
    },
    [...buffers, ...(source ? [source] : [])] as Transferable[],
    (reply) => reply.written!,
    "地图写入失败",
    signal,
  );
}

/**
 * Rewrite an open `.data` file with the editor's changes.
 *
 * Only what the plan names is re-encoded; every other actor and every byte
 * outside the actor array is spliced from `sourceBytes`, which is transferred
 * and must not be reused by the caller.
 */
// 中文：按编辑计划改写已打开的 .data。
export function editMapFile(sourceBytes: ArrayBuffer, plan: EditPlan, signal?: AbortSignal): Promise<BuiltMap> {
  return request<BuiltMap>(
    { type: "build", target: "edit", sourceBytes, plan },
    [sourceBytes],
    (reply) => reply.written!,
    "地图保存失败",
    signal,
  );
}

/** Write a fresh map whose contents are exactly `actors`. */
// 中文：由完整演员列表直接生成新地图。
export function buildMapFromActors(
  actors: ActorSpec[],
  blankOptions: BlankMapOptions,
  itemParams?: ItemParamTable,
  links?: MapLinks,
  signal?: AbortSignal,
): Promise<BuiltMap> {
  return request<BuiltMap>(
    { type: "build", target: "blank", actors, blankOptions, itemParams, links },
    [],
    (reply) => reply.written!,
    "地图写入失败",
    signal,
  );
}

function ownedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

// 中文：在 Worker 内为 .cugc/.ugcp 归档加密加壳。
export function sealArchiveEnvelopeInWorker(
  kind: ArchiveEnvelopeKind,
  zip: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = ownedArrayBuffer(zip);
  return request(
    { type: "seal-archive", kind, bytes },
    [bytes],
    (reply) => Uint8Array.from(reply.archiveBytes!),
    `${kind.toUpperCase()} 文件加密失败`,
    signal,
  );
}

// 中文：在 Worker 内解密并解开归档外壳。
export function openArchiveEnvelopeInWorker(
  kind: ArchiveEnvelopeKind,
  envelope: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  // Public decoders retain ownership of their input; transfer only this copy.
  const bytes = ownedArrayBuffer(envelope);
  return request(
    { type: "open-archive", kind, bytes },
    [bytes],
    (reply) => Uint8Array.from(reply.archiveBytes!),
    `${kind.toUpperCase()} 文件解密失败`,
    signal,
  );
}
