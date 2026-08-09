/// <reference lib="webworker" />
/**
 * Compiler worker: the only place the protected parser executes.
 *
 * It receives the runtime-assembled AES key and the encrypted pack URL, fetches
 * and decrypts the pack, imports the obfuscated module from a blob URL, and runs
 * it against the user's `.data` bytes.  The decrypted parser source lives only
 * inside this worker's memory for the lifetime of a single blob import; the app
 * bundle never contains readable format logic.
 */

interface CompileRequest {
  type: "compile";
  id: number;
  fileBytes: ArrayBuffer;
  displayName: string;
  key: Uint8Array;
  packUrl: string;
}

interface PackModule {
  default: { compile(bytes: Uint8Array, displayName: string): Promise<CompiledPayload> };
}

interface CompiledPayload {
  importedMap: unknown;
  loadedScene: { manifestUrl: string; manifest: unknown; actors: ArrayBuffer; navmesh: ArrayBuffer | null };
  sourceBytes: Uint8Array;
}

let compileFn: PackModule["default"]["compile"] | null = null;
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
    compileFn = module.default.compile;
  } finally {
    URL.revokeObjectURL(url);
  }
}

self.onmessage = async (event: MessageEvent<CompileRequest>) => {
  const { id, fileBytes, displayName, key, packUrl } = event.data;
  try {
    if (!initPromise) initPromise = initialize(key, packUrl);
    try {
      await initPromise;
    } catch (error) {
      // A failed init must be retryable on the next file, not cached forever.
      initPromise = null;
      throw error;
    }
    if (!compileFn) throw new Error("parser pack failed to initialize");
    const compiled = await compileFn(new Uint8Array(fileBytes), displayName);
    const loaded = compiled.loadedScene;
    const transfer: Transferable[] = [loaded.actors, compiled.sourceBytes.buffer];
    if (loaded.navmesh) transfer.push(loaded.navmesh);
    self.postMessage(
      { type: "compiled", id, importedMap: compiled.importedMap, loadedScene: loaded, sourceBytes: compiled.sourceBytes },
      transfer,
    );
  } catch (error) {
    self.postMessage({ type: "error", id, message: error instanceof Error ? error.message : String(error) });
  }
};
