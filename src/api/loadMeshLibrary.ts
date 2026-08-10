import { BufferAttribute, BufferGeometry, Mesh } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { requestBuffer, requestJson } from "./client";
import { failureFrom, invalid, isAbort, loaded, REVALIDATE, versionMismatch, type ArtifactResult } from "./artifact";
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
 * Give one baked geometry the attribute set every batch expects.
 *
 * Normals are not baked -- the reader deliberately decodes as few packed vertex
 * formats as possible -- so they are computed here. UVs are baked, and are what
 * the diffuse library is sampled with, but an asset cooked without a texture
 * channel has none; `BatchedMesh` copies whatever attributes its first geometry
 * declares and then rejects every later one that is missing them, so that asset
 * would poison whichever batch it landed in. It gets a zero UV instead, which
 * costs it one texel of its own texture and leaves every other asset's
 * coordinates intact.
 */
function conformAttributes(geometry: BufferGeometry): BufferGeometry {
  geometry.computeVertexNormals();
  if (!geometry.hasAttribute("uv")) {
    const vertices = geometry.getAttribute("position").count;
    geometry.setAttribute("uv", new BufferAttribute(new Float32Array(vertices * 2), 2));
  }
  return geometry;
}

/**
 * Load the baked asset library.
 *
 * The library holds one named mesh per asset key, already in the scene's
 * coordinate system.
 */
export async function loadMeshLibrary(signal?: AbortSignal): Promise<ArtifactResult<MeshLibrary>> {
  try {
    const index = await requestJson<MeshLibraryIndex>(MESH_INDEX_URL, REVALIDATE, signal);
    if (index?.schemaVersion !== 1) return invalid(versionMismatch("模型库", index, 1, "meshes"));
    if (!Array.isArray(index.assets) || !index.url) {
      return invalid("模型库索引缺少 assets 或 url 字段，请重新运行 python -m tools.map_baker meshes");
    }

    const libraryUrl = new URL(index.url, new URL(ARTIFACT_BASE, window.location.href));
    // Pinned to the index's digest for the same reason as the texture payload:
    // a cached glb from an earlier bake would fail the check below rather than
    // be refetched.
    libraryUrl.search = `v=${index.sha256.slice(0, 16)}`;
    const response = await requestBuffer(libraryUrl.toString(), signal);
    const payload = await response.arrayBuffer();
    if (payload.byteLength !== index.byteLength || (await sha256(payload)) !== index.sha256.toLowerCase()) {
      return invalid("模型库数据与索引不一致，请重新运行 tools.map_baker meshes");
    }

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
      geometryByAssetKey.set(asset.assetKey, conformAttributes(geometry));
    }
    return loaded({ geometryByAssetKey, triangleCount: index.triangleCount });
  } catch (error) {
    if (isAbort(error)) throw error;
    return failureFrom(error, "模型库");
  }
}
