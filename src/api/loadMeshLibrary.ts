import { BufferGeometry, Mesh } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { requestBuffer, requestJson } from "./client";
import type { MeshLibraryIndex } from "./contracts";

export const MESH_INDEX_URL = "/artifacts/mesh-v1/index.json";
// `index.url` is relative to the artifact root, not to the index's own folder.
const ARTIFACT_BASE = "/artifacts/";

export interface MeshLibrary {
  geometryByAssetKey: Map<string, BufferGeometry>;
  triangleCount: number;
}

async function sha256(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (part) => part.toString(16).padStart(2, "0")).join("");
}

/**
 * Load the baked asset library.
 *
 * The library holds one named mesh per asset key, already in the scene's
 * coordinate system. Normals are not baked -- the reader deliberately decodes
 * as few packed vertex formats as possible -- so they are computed here, which
 * also gives the batch the exact attribute set the placeholder box has.
 */
export async function loadMeshLibrary(signal?: AbortSignal): Promise<MeshLibrary | null> {
  try {
    const index = await requestJson<MeshLibraryIndex>(MESH_INDEX_URL, undefined, signal);
    if (index?.schemaVersion !== 1 || !Array.isArray(index.assets) || !index.url) return null;

    const libraryUrl = new URL(index.url, new URL(ARTIFACT_BASE, window.location.href)).toString();
    const response = await requestBuffer(libraryUrl, signal);
    const payload = await response.arrayBuffer();
    if (payload.byteLength !== index.byteLength) throw new Error("Mesh library byte length does not match its index");
    if ((await sha256(payload)) !== index.sha256.toLowerCase()) throw new Error("Mesh library SHA-256 does not match its index");

    const gltf = await new GLTFLoader().parseAsync(payload, ARTIFACT_BASE);
    const geometryByName = new Map<string, BufferGeometry>();
    gltf.scene.traverse((object) => {
      const mesh = object as Mesh;
      if (mesh.isMesh && typeof mesh.name === "string") geometryByName.set(mesh.name, mesh.geometry);
    });

    const geometryByAssetKey = new Map<string, BufferGeometry>();
    for (const asset of index.assets) {
      const geometry = geometryByName.get(asset.mesh);
      if (!geometry || !asset.assetKey) continue;
      geometry.computeVertexNormals();
      geometry.deleteAttribute("uv");
      geometryByAssetKey.set(asset.assetKey, geometry);
    }
    return { geometryByAssetKey, triangleCount: index.triangleCount };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return null;
  }
}
