/// <reference lib="webworker" />
/**
 * Compiler worker: the only place the protected UGC core executes.
 *
 * The encrypted pack is decrypted and instantiated as an import-free WASM
 * module in this worker. Requests and responses cross its deliberately small
 * `m/a/f/r` ABI as versioned flat binary frames; decrypted code and format
 * internals never become JavaScript source or app-side object graphs.
 */

// 中文：受保护 UGC WASM 的唯一执行点：取包、解密、实例化、跑帧。

import type { MapLinks } from "../api/contracts";
import type {
  ArchiveEnvelopeKind,
  ActorBatch,
  ActorSpec,
  BlankMapOptions,
  EditPlan,
  ItemParamTable,
} from "../data/compileInWorker";
import { decryptAesGcm } from "../data/ugc/aesGcm";
import {
  decodeBlobResponse,
  decodeBuildResponse,
  decodeCompileResponse,
  encodeBuildRequest,
  encodeCompileRequest,
  encodeOpenArchiveRequest,
  encodeSealArchiveRequest,
  type WasmBuildRequest,
} from "../data/ugc/wasmProtocol";

interface PackRequestBase {
  id: number;
  key: Uint8Array;
  packUrl: string;
}

interface CompileRequest extends PackRequestBase {
  type: "compile";
  fileBytes: ArrayBuffer;
  displayName: string;
}

interface BuildRequest extends PackRequestBase {
  type: "build";
  target: "blank" | "append" | "edit";
  /** Generators: one packed batch, or several when record modes are mixed. */
  batch?: ActorBatch | ActorBatch[];
  /** The editor: individual actors for a fresh map. */
  actors?: ActorSpec[];
  /** The editor: what to change about `sourceBytes`. */
  plan?: EditPlan;
  /** Present for an append or an edit; the file being written into. */
  sourceBytes?: ArrayBuffer;
  blankOptions?: Partial<BlankMapOptions>;
  itemParams?: ItemParamTable;
  /** The editor: the relationship maps a fresh map should carry. */
  links?: MapLinks;
}

interface ArchiveRequest extends PackRequestBase {
  type: "seal-archive" | "open-archive";
  kind: ArchiveEnvelopeKind;
  bytes: ArrayBuffer;
}

type PackRequest = CompileRequest | BuildRequest | ArchiveRequest;

// 中文：m/a/f/r 精简 ABI：线性内存、分配、释放、执行一帧。
interface UgcWasmExports extends WebAssembly.Exports {
  /** Linear memory. */
  m: WebAssembly.Memory;
  /** Allocate `size` bytes, returning their pointer or zero on failure. */
  a(size: number): number;
  /** Free the exact pointer/size pair returned by `a` or `r`. */
  f(pointer: number, size: number): void;
  /** Run one frame; result is `(length << 32) | pointer`, or zero. */
  r(pointer: number, size: number): bigint;
}

let wasm: UgcWasmExports | null = null;
let initPromise: Promise<void> | null = null;

function requireExports(instance: WebAssembly.Instance): UgcWasmExports {
  const candidate = instance.exports as Partial<UgcWasmExports>;
  if (!(candidate.m instanceof WebAssembly.Memory)
      || typeof candidate.a !== "function"
      || typeof candidate.f !== "function"
      || typeof candidate.r !== "function") {
    throw new Error("UGC WASM pack does not expose the expected m/a/f/r ABI");
  }
  return candidate as UgcWasmExports;
}

function requireMemoryRange(memory: WebAssembly.Memory, pointer: number, size: number, label: string): void {
  const byteLength = memory.buffer.byteLength;
  if (!Number.isInteger(pointer)
      || !Number.isInteger(size)
      || pointer < 0
      || size < 0
      || pointer > byteLength
      || size > byteLength - pointer) {
    throw new Error(`${label} is outside WASM memory: ${pointer}+${size}/${byteLength}`);
  }
}

console.info("如果你想知道原理或代码，可以联系我主页的邮箱：https://www.miyo.wiki");

async function initialize(key: Uint8Array, packUrl: string): Promise<void> {
  // 中文：包布局为前 12 字节 IV + 其余密文。
  const response = await fetch(packUrl);
  if (!response.ok) throw new Error(`failed to fetch UGC WASM pack (${response.status})`);
  const packBytes = new Uint8Array(await response.arrayBuffer());
  if (packBytes.length < 28) throw new Error(`encrypted UGC WASM pack is too small: ${packBytes.length} bytes`);

  const plaintext = await decryptAesGcm(key, packBytes.subarray(0, 12), packBytes.subarray(12));
  const instantiated = await WebAssembly.instantiate(plaintext, {});
  const imports = WebAssembly.Module.imports(instantiated.module);
  if (imports.length !== 0) {
    throw new Error(`UGC WASM pack unexpectedly imports ${imports.map((entry) => `${entry.module}.${entry.name}`).join(", ")}`);
  }
  wasm = requireExports(instantiated.instance);
}

async function requirePack(key: Uint8Array, packUrl: string): Promise<UgcWasmExports> {
  // 中文：缓存初始化结果，但失败时不缓存，允许重试。
  if (!initPromise) initPromise = initialize(key, packUrl);
  try {
    await initPromise;
  } catch (error) {
    // Do not cache a transient fetch, decrypt, or instantiation failure.
    initPromise = null;
    wasm = null;
    throw error;
  }
  if (!wasm) throw new Error("UGC WASM pack failed to initialize");
  return wasm;
}

/** Invoke one synchronous WASM request and take ownership of a copied reply. */
// 中文：分配→写入→执行；返回句柄高 32 位是长度、低 32 位是指针。
function runFrame(api: UgcWasmExports, request: Uint8Array): Uint8Array {
  const requestPointer = api.a(request.byteLength) >>> 0;
  if (requestPointer === 0) throw new Error(`UGC WASM could not allocate a ${request.byteLength}-byte request`);
  requireMemoryRange(api.m, requestPointer, request.byteLength, "UGC WASM request allocation");
  let handle = 0n;
  try {
    new Uint8Array(api.m.buffer, requestPointer, request.byteLength).set(request);
    handle = api.r(requestPointer, request.byteLength);
  } finally {
    api.f(requestPointer, request.byteLength);
  }
  if (handle === 0n) throw new Error("UGC WASM returned no response frame");

  const unsignedHandle = BigInt.asUintN(64, handle);
  const responsePointer = Number(unsignedHandle & 0xffff_ffffn) >>> 0;
  const responseLength = Number(unsignedHandle >> 32n) >>> 0;
  // An out-of-range handle is not safe to pass back to the module's allocator.
  requireMemoryRange(api.m, responsePointer, responseLength, "UGC WASM response allocation");
  try {
    // `f` invalidates this range, so no decoder may see a view into it.
    return new Uint8Array(api.m.buffer, responsePointer, responseLength).slice();
  } finally {
    api.f(responsePointer, responseLength);
  }
}

async function runCompile(request: CompileRequest): Promise<void> {
  // 中文：源文件仍由 JS 保留，只把解码后的产物转移回主线程。
  const api = await requirePack(request.key, request.packUrl);
  const sourceBytes = new Uint8Array(request.fileBytes);
  const response = runFrame(api, encodeCompileRequest(sourceBytes, request.displayName));
  const compiled = decodeCompileResponse(response, { displayName: request.displayName, sourceBytes });
  const loaded = compiled.loadedScene;
  const transfer: Transferable[] = [loaded.actors, compiled.sourceBytes.buffer];
  if (loaded.navmesh) transfer.push(loaded.navmesh);
  self.postMessage(
    { type: "compiled", id: request.id, importedMap: compiled.importedMap, loadedScene: loaded, sourceBytes: compiled.sourceBytes },
    transfer,
  );
}

/** Rebuild the flat protocol request from the app's structured worker message. */
// 中文：把结构化的 Worker 消息收敛成扁平协议请求。
function buildArguments(request: BuildRequest): WasmBuildRequest {
  const sourceBytes = request.sourceBytes ? new Uint8Array(request.sourceBytes) : null;
  if (request.target === "edit") {
    if (!sourceBytes) throw new Error("an edit needs the file it is editing");
    if (!request.plan) throw new Error("an edit needs an edit plan");
    return { target: "edit", sourceBytes, plan: request.plan };
  }
  if (request.target === "append") {
    if (!sourceBytes) throw new Error("an append needs the file it is appending to");
    if (!request.batch) throw new Error("an append needs an actor batch");
    return { target: "append", batch: request.batch, sourceBytes, itemParams: request.itemParams };
  }
  if (request.batch !== undefined) {
    return {
      target: "blank",
      batch: request.batch,
      options: request.blankOptions,
      itemParams: request.itemParams,
    };
  }
  return {
    target: "blank",
    actors: request.actors ?? [],
    options: request.blankOptions,
    itemParams: request.itemParams,
    links: request.links,
  };
}

async function runBuild(request: BuildRequest): Promise<void> {
  // 中文：写回结果直接转移，避免地图字节再拷一份。
  const api = await requirePack(request.key, request.packUrl);
  const response = runFrame(api, encodeBuildRequest(buildArguments(request)));
  const written = decodeBuildResponse(response);
  self.postMessage({ type: "built", id: request.id, written }, [written.bytes.buffer]);
}

async function runArchive(request: ArchiveRequest): Promise<void> {
  // 中文：加壳与解壳共用同一帧格式，仅帧类型不同。
  const api = await requirePack(request.key, request.packUrl);
  const source = new Uint8Array(request.bytes);
  const frame = request.type === "seal-archive"
    ? encodeSealArchiveRequest(request.kind, source)
    : encodeOpenArchiveRequest(request.kind, source);
  const bytes = decodeBlobResponse(runFrame(api, frame));
  self.postMessage({ type: "archive-bytes", id: request.id, archiveBytes: bytes }, [bytes.buffer]);
}

self.onmessage = async (event: MessageEvent<PackRequest>) => {
  const request = event.data;
  try {
    if (request.type === "compile") await runCompile(request);
    else if (request.type === "build") await runBuild(request);
    else if (request.type === "seal-archive" || request.type === "open-archive") await runArchive(request);
    else throw new Error("unsupported UGC worker request");
  } catch (error) {
    self.postMessage({ type: "error", id: request.id, message: error instanceof Error ? error.message : String(error) });
  }
};
