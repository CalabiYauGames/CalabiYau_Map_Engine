/// <reference lib="webworker" />
/**
 * Compiler worker: the only place the protected parser executes.
 *
 * It receives the runtime-assembled AES key and the encrypted pack URL, fetches
 * and decrypts the pack, imports the obfuscated module from a blob URL, and runs
 * it against the user's `.data` bytes.  The decrypted parser source lives only
 * inside this worker's memory for the lifetime of a single blob import; the app
 * bundle never contains readable format logic.
 *
 * The same worker also writes files, because writing needs exactly the format
 * knowledge that reading does and there is no reason to unpack it twice.
 */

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

/** Grid blocks, uniform plates or per-actor scaled boxes, matching the pack's `ActorBatch`. */
type ActorBatch =
  | { kind: "blocks"; cells: Uint16Array; colors: Uint8Array; itemIds: Uint16Array; rotation: number }
  | {
    kind: "plates";
    positions: Float32Array;
    colors: Uint8Array;
    itemIds: Uint16Array;
    scale: [number, number, number];
    rotation: [number, number, number];
  }
  | {
    kind: "boxes";
    positions: Float32Array;
    scales: Float32Array;
    colors: Uint8Array;
    itemIds: Uint16Array;
    rotation: [number, number, number];
  };

/**
 * What to write, in the pack's own `BuildRequest` shape minus its byte arrays.
 *
 * The typed arrays cross the worker boundary as transferables and the plans as
 * structured clones, so the request is reassembled here rather than forwarded:
 * everything below `target` is opaque to this file and typed in the pack.
 */
interface BuildRequest extends PackRequestBase {
  type: "build";
  target: "blank" | "append" | "edit";
  /** Generators: one packed batch, or several when record modes are mixed. */
  batch?: ActorBatch | ActorBatch[];
  /** The editor: individual actors for a fresh map. */
  actors?: unknown[];
  /** The editor: what to change about `sourceBytes`. */
  plan?: unknown;
  /** Present for an append or an edit; the file being written into. */
  sourceBytes?: ArrayBuffer;
  blankOptions?: Record<string, unknown>;
  /**
   * Generators: the custom-property defaults per ItemID.
   *
   * A batch names only an ItemID per actor, so the floats an item's record has
   * to carry after its dye have to be looked up rather than carried; the pack
   * refuses nothing without it, it just writes the dye alone.
   */
  itemParams?: Record<number, number[]>;
  /** The editor: the relationship maps a fresh map should carry. */
  links?: unknown;
}

type PackRequest = CompileRequest | BuildRequest;

interface WrittenMap {
  bytes: Uint8Array;
  actorCount: number;
  mapSize: number;
  gameMode: number;
  fileVersion: number;
  sourceActorCount?: number;
  deletedCount?: number;
  editedCount?: number;
  addedCount?: number;
}

interface PackModule {
  default: {
    compile(bytes: Uint8Array, displayName: string): Promise<CompiledPayload>;
    build(request: unknown): Promise<WrittenMap>;
  };
}

interface CompiledPayload {
  importedMap: unknown;
  loadedScene: { manifestUrl: string; manifest: unknown; actors: ArrayBuffer; navmesh: ArrayBuffer | null };
  sourceBytes: Uint8Array;
}

let pack: PackModule["default"] | null = null;
let initPromise: Promise<void> | null = null;

async function initialize(key: Uint8Array, packUrl: string): Promise<void> {
  const packBytes = new Uint8Array(await (await fetch(packUrl)).arrayBuffer());
  const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, "AES-GCM", false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: packBytes.subarray(0, 12) as BufferSource },
    cryptoKey,
    packBytes.subarray(12) as BufferSource,
  );
  const source = new TextDecoder().decode(new Uint8Array(plaintext));
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  try {
    const module = (await import(/* @vite-ignore */ url)) as PackModule;
    pack = module.default;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function requirePack(key: Uint8Array, packUrl: string): Promise<PackModule["default"]> {
  if (!initPromise) initPromise = initialize(key, packUrl);
  try {
    await initPromise;
  } catch (error) {
    // A failed init must be retryable on the next file, not cached forever.
    initPromise = null;
    throw error;
  }
  if (!pack) throw new Error("parser pack failed to initialize");
  return pack;
}

async function runCompile(request: CompileRequest): Promise<void> {
  const api = await requirePack(request.key, request.packUrl);
  const compiled = await api.compile(new Uint8Array(request.fileBytes), request.displayName);
  const loaded = compiled.loadedScene;
  const transfer: Transferable[] = [loaded.actors, compiled.sourceBytes.buffer];
  if (loaded.navmesh) transfer.push(loaded.navmesh);
  self.postMessage(
    { type: "compiled", id: request.id, importedMap: compiled.importedMap, loadedScene: loaded, sourceBytes: compiled.sourceBytes },
    transfer,
  );
}

/** Rebuild the pack's `BuildRequest` from what survived the worker boundary. */
function buildArguments(request: BuildRequest): unknown {
  const source = request.sourceBytes ? new Uint8Array(request.sourceBytes) : null;
  if (request.target === "edit") {
    if (!source) throw new Error("an edit needs the file it is editing");
    return { target: "edit", sourceBytes: source, plan: request.plan };
  }
  if (request.target === "append") {
    if (!source) throw new Error("an append needs the file it is appending to");
    return { target: "append", batch: request.batch, sourceBytes: source, itemParams: request.itemParams };
  }
  return request.batch
    ? { target: "blank", batch: request.batch, options: { ...request.blankOptions, itemParams: request.itemParams } }
    : { target: "blank", actors: request.actors ?? [], options: { ...request.blankOptions, itemParams: request.itemParams }, links: request.links };
}

async function runBuild(request: BuildRequest): Promise<void> {
  const api = await requirePack(request.key, request.packUrl);
  const written = await api.build(buildArguments(request));
  self.postMessage({ type: "built", id: request.id, written }, [written.bytes.buffer]);
}

self.onmessage = async (event: MessageEvent<PackRequest>) => {
  const request = event.data;
  try {
    if (request.type === "build") await runBuild(request);
    else await runCompile(request);
  } catch (error) {
    self.postMessage({ type: "error", id: request.id, message: error instanceof Error ? error.message : String(error) });
  }
};
