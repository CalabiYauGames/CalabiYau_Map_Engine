import { readFileSync } from "node:fs";
import { assembleKey } from "../generated/packKey";
import type { ArchiveEnvelopeKind, BuiltMap, CompiledMap } from "../data/compileInWorker";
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

interface UgcWasmExports extends WebAssembly.Exports {
  m: WebAssembly.Memory;
  a(size: number): number;
  f(pointer: number, size: number): void;
  r(pointer: number, size: number): bigint;
}

export interface WasmPack {
  readonly module: WebAssembly.Module;
  readonly exports: UgcWasmExports;
  run(request: Uint8Array): Uint8Array;
  compile(sourceBytes: Uint8Array, displayName: string): CompiledMap;
  build(request: WasmBuildRequest): BuiltMap;
  sealArchive(kind: ArchiveEnvelopeKind, zip: Uint8Array): Uint8Array<ArrayBuffer>;
  openArchive(kind: ArchiveEnvelopeKind, envelope: Uint8Array): Uint8Array<ArrayBuffer>;
}

function checkedRange(memory: WebAssembly.Memory, pointer: number, size: number, label: string): void {
  if (!Number.isInteger(pointer) || !Number.isInteger(size) || pointer < 0 || size < 0 || pointer + size > memory.buffer.byteLength) {
    throw new Error(`${label} is outside WASM memory: ${pointer}+${size}/${memory.buffer.byteLength}`);
  }
}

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

async function decryptPack(packPath: string): Promise<Uint8Array<ArrayBuffer>> {
  const pack = Uint8Array.from(readFileSync(packPath));
  if (pack.length < 12 + 16) throw new Error(`encrypted UGC pack is too small: ${pack.length} bytes`);
  const key = await crypto.subtle.importKey("raw", assembleKey(), "AES-GCM", false, ["decrypt"]);
  return new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: pack.slice(0, 12) },
    key,
    pack.slice(12),
  ));
}

export async function loadWasmPack(packPath: string): Promise<WasmPack> {
  const module = new WebAssembly.Module(await decryptPack(packPath));
  const instance = new WebAssembly.Instance(module, {});
  const exports = requireExports(instance);

  const run = (request: Uint8Array): Uint8Array => {
    const requestPointer = exports.a(request.byteLength) >>> 0;
    if (requestPointer === 0) throw new Error(`WASM could not allocate a ${request.byteLength}-byte request`);
    checkedRange(exports.m, requestPointer, request.byteLength, "request allocation");
    new Uint8Array(exports.m.buffer, requestPointer, request.byteLength).set(request);

    let handle: bigint;
    try {
      handle = exports.r(requestPointer, request.byteLength);
    } finally {
      exports.f(requestPointer, request.byteLength);
    }
    if (handle === 0n) throw new Error("WASM returned no response frame");

    const responsePointer = Number(handle & 0xffff_ffffn) >>> 0;
    const responseLength = Number(BigInt.asUintN(64, handle) >> 32n) >>> 0;
    checkedRange(exports.m, responsePointer, responseLength, "response allocation");
    try {
      return new Uint8Array(exports.m.buffer, responsePointer, responseLength).slice();
    } finally {
      exports.f(responsePointer, responseLength);
    }
  };

  return {
    module,
    exports,
    run,
    compile(sourceBytes, displayName) {
      const response = run(encodeCompileRequest(sourceBytes, displayName));
      return decodeCompileResponse(response, { sourceBytes, displayName });
    },
    build(request) {
      return decodeBuildResponse(run(encodeBuildRequest(request)));
    },
    sealArchive(kind, zip) {
      return decodeBlobResponse(run(encodeSealArchiveRequest(kind, zip)));
    },
    openArchive(kind, envelope) {
      return decodeBlobResponse(run(encodeOpenArchiveRequest(kind, envelope)));
    },
  };
}
