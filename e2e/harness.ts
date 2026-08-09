/**
 * End-to-end harness for the pure-frontend compile pipeline.
 *
 * Exposes `window.runCompile(url)` which fetches a `.data` file and runs it
 * through the real browser path: the protected compiler worker (`?url` pack
 * fetch -> WebCrypto AES-GCM decrypt -> Blob module import -> obfuscated
 * compile) followed by the actor decode worker.  A Playwright driver calls it
 * and asserts the results, exercising everything Node cannot (module workers,
 * blob imports, real WebCrypto in a worker).
 */
import { compileMapFile } from "../src/data/compileInWorker";
import { decodeScene } from "../src/workers/decodeScene";
import type { SceneManifest } from "../src/api/contracts";

declare global {
  interface Window {
    runCompile(url: string): Promise<{
      sceneKey: string;
      actorCount: number;
      navmeshTriangles: number;
      chunkCount: number;
      instanceCount: number;
    }>;
  }
}

window.runCompile = async (url) => {
  const status = document.getElementById("status");
  if (status) status.textContent = "compiling";
  const bytes = await (await fetch(url)).arrayBuffer();
  const compiled = await compileMapFile(bytes, "e2e");
  const manifest = compiled.loadedScene.manifest as SceneManifest;
  const decoded = await decodeScene(compiled.loadedScene.actors, 1);
  const instanceCount = decoded.chunks.reduce((total, chunk) => total + chunk.matrices.length / 16, 0);
  if (status) status.textContent = "done";
  return {
    sceneKey: compiled.importedMap.sceneKey,
    actorCount: manifest.actorCount,
    navmeshTriangles: manifest.navmesh?.triangleCount ?? 0,
    chunkCount: decoded.chunks.length,
    instanceCount,
  };
};
