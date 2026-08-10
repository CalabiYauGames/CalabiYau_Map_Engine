/**
 * Read a model file into the flat arrays the voxelizer wants.
 *
 * The browser-only half of the tool, and the only place three.js appears in
 * this generator. Everything downstream works on typed arrays, which is what
 * lets the solve run in a worker; this module's whole job is to get there from
 * a `File`.
 *
 * Two kinds of input, and they are genuinely different:
 *
 * - A **mesh** (glTF, GLB, OBJ, STL, FBX, PLY) is baked down to a triangle soup
 *   in world space, with every mesh's own transform already applied and every
 *   material's texture decoded to bytes. Instancing, hierarchies and skinning
 *   are all resolved here so nothing downstream has to know they existed.
 * - A **MagicaVoxel `.vox`** is already a voxel model, and turning it into
 *   triangles only to voxelize them back would be a lossy round trip of
 *   something that was exact to begin with. It keeps its own path.
 *
 * Colour comes out as sRGB display bytes throughout, because that is the space
 * the paint formula, the game's colour picker and an image file all agree on.
 */

import {
  Box3,
  BufferGeometry,
  Color,
  ClampToEdgeWrapping,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  SRGBColorSpace,
  Texture,
  Vector3,
} from "three";
import type { Rgb } from "../imageMap/paintFormula";
import type { ModelGeometry, SparseVoxels, SurfaceMaterial } from "./voxelize";
import type { UpAxis } from "./planModel";

/** What every loader here can read, as lower-case extensions. */
export const MODEL_EXTENSIONS = ["glb", "gltf", "obj", "stl", "fbx", "ply", "vox"] as const;

export const MODEL_FILE_ACCEPT = MODEL_EXTENSIONS.map((extension) => `.${extension}`).join(",");

/**
 * The most triangles one model may carry.
 *
 * Rasterization is linear in triangles, so this is a patience limit rather than
 * a memory one: a million-triangle scan takes seconds per solve, and the tool
 * re-solves on every slider drag.
 */
export const MAX_TRIANGLES = 1_500_000;

/** Textures are decoded once and sampled per voxel, so oversized ones only cost memory. */
const MAX_TEXTURE_EDGE = 2048;

export interface LoadedModel {
  name: string;
  /** Triangles in the file's own space, or null for a voxel model. */
  geometry: ModelGeometry | null;
  materials: SurfaceMaterial[];
  /** A voxel model straight from the file, or null for a mesh. */
  voxels: SparseVoxels | null;
  /** The axis the file's convention calls up, as a starting guess. */
  upAxis: UpAxis;
  /**
   * Resolution that reproduces the source exactly, when there is one.
   *
   * Only a voxel model has an answer: it is the model's own height in voxels.
   * A mesh has no native resolution at all, which is the point of asking for
   * one.
   */
  nativeResolution: number | null;
  triangleCount: number;
  /** The model's extent in its own units, before any orientation is applied. */
  size: [number, number, number];
  /** Textures that were decoded, for the caller to report. */
  textures: number;
}

function extensionOf(name: string): string {
  const match = /\.([^.]+)$/.exec(name);
  return match ? match[1].toLowerCase() : "";
}

/* -------------------------------------------------------------------------- *
 * Materials
 * -------------------------------------------------------------------------- */

/**
 * A texture's pixels, as straight sRGB bytes.
 *
 * Drawn through a canvas rather than read from the source: a texture's image
 * may be an `ImageBitmap`, an `HTMLImageElement` or a compressed blob, and the
 * canvas is the one thing that flattens all of them. Oversized images are
 * reduced on the way through, because one voxel already spans many texels and
 * an 8K albedo is 256 MB of bytes for detail nothing will ever sample.
 */
function decodeTexture(texture: Texture): { pixels: Uint8ClampedArray; width: number; height: number; repeat: boolean } | null {
  const image = texture.image as CanvasImageSource & { width?: number; height?: number };
  const width = Number(image?.width ?? 0);
  const height = Number(image?.height ?? 0);
  if (!(width > 0) || !(height > 0)) return null;
  const shrink = Math.min(1, MAX_TEXTURE_EDGE / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * shrink));
  const targetHeight = Math.max(1, Math.round(height * shrink));
  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  try {
    context.drawImage(image, 0, 0, targetWidth, targetHeight);
    return {
      pixels: context.getImageData(0, 0, targetWidth, targetHeight).data,
      width: targetWidth,
      height: targetHeight,
      repeat: texture.wrapS !== ClampToEdgeWrapping,
    };
  } catch {
    // A texture from another origin taints the canvas. Nothing can be read from
    // it, so the material falls back to its flat colour rather than failing.
    return null;
  }
}

/** A material's own colour as sRGB bytes; three keeps it in the working space. */
function materialColor(color: Color | undefined): Rgb {
  if (!color) return [255, 255, 255];
  const hex = color.getHex(SRGBColorSpace);
  return [(hex >> 16) & 0xff, (hex >> 8) & 0xff, hex & 0xff];
}

type AnyMaterial = MeshStandardMaterial | MeshBasicMaterial;

function readMaterial(material: AnyMaterial, cache: Map<Texture, ReturnType<typeof decodeTexture>>): SurfaceMaterial {
  const map = (material as MeshStandardMaterial).map ?? null;
  let texture = null;
  if (map) {
    if (!cache.has(map)) cache.set(map, decodeTexture(map));
    texture = cache.get(map) ?? null;
  }
  return {
    color: materialColor((material as MeshStandardMaterial).color),
    opacity: material.transparent ? material.opacity : 1,
    texture,
  };
}

/* -------------------------------------------------------------------------- *
 * Meshes
 * -------------------------------------------------------------------------- */

interface Collected {
  positions: number[];
  uvs: number[];
  colors: number[];
  materials: number[];
  hasUvs: boolean;
  hasColors: boolean;
}

/**
 * Vertex colour attributes are linear working-space values in three, and the
 * voxelizer wants display bytes, so the transfer curve is applied on the way
 * out. Attributes stored as bytes are already normalised to 0-1 by three.
 */
function linearToSrgbByte(value: number): number {
  const clamped = value <= 0 ? 0 : value >= 1 ? 1 : value;
  const channel = clamped <= 0.0031308 ? clamped * 12.92 : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return Math.round(channel * 255);
}

/** Append one mesh's triangles, in world space, to the running soup. */
function collectMesh(mesh: Mesh, out: Collected, materials: SurfaceMaterial[], cache: Map<Texture, ReturnType<typeof decodeTexture>>): void {
  const geometry = mesh.geometry as BufferGeometry;
  const position = geometry.getAttribute("position");
  if (!position) return;
  const uv = geometry.getAttribute("uv");
  const color = geometry.getAttribute("color");
  const index = geometry.getIndex();
  const groups = geometry.groups.length > 0 ? geometry.groups : [{ start: 0, count: index ? index.count : position.count, materialIndex: 0 }];
  const meshMaterials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  const vertex = new Vector3();
  mesh.updateWorldMatrix(true, false);

  for (const group of groups) {
    const source = meshMaterials[group.materialIndex ?? 0] ?? meshMaterials[0];
    materials.push(readMaterial(source as AnyMaterial, cache));
    const materialIndex = materials.length - 1;
    const end = group.count === Infinity ? (index ? index.count : position.count) : group.start + group.count;
    for (let at = group.start; at + 2 < end; at += 3) {
      for (let corner = 0; corner < 3; corner += 1) {
        const vertexIndex = index ? index.getX(at + corner) : at + corner;
        vertex.fromBufferAttribute(position, vertexIndex).applyMatrix4(mesh.matrixWorld);
        out.positions.push(vertex.x, vertex.y, vertex.z);
        if (uv) {
          out.uvs.push(uv.getX(vertexIndex), uv.getY(vertexIndex));
          out.hasUvs = true;
        } else {
          out.uvs.push(0, 0);
        }
        if (color) {
          out.colors.push(
            linearToSrgbByte(color.getX(vertexIndex)),
            linearToSrgbByte(color.getY(vertexIndex)),
            linearToSrgbByte(color.getZ(vertexIndex)),
          );
          out.hasColors = true;
        } else {
          out.colors.push(255, 255, 255);
        }
      }
      out.materials.push(materialIndex);
    }
  }
}

function collectScene(root: Object3D): { geometry: ModelGeometry; materials: SurfaceMaterial[]; textures: number } {
  const out: Collected = { positions: [], uvs: [], colors: [], materials: [], hasUvs: false, hasColors: false };
  const materials: SurfaceMaterial[] = [];
  const cache = new Map<Texture, ReturnType<typeof decodeTexture>>();
  root.updateMatrixWorld(true);
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh || !mesh.visible) return;
    collectMesh(mesh, out, materials, cache);
  });
  if (out.materials.length === 0) throw new Error("这个文件里没有可用的网格。");
  if (out.materials.length > MAX_TRIANGLES) {
    throw new Error(`模型有 ${out.materials.length.toLocaleString()} 个三角面，超过上限 ${MAX_TRIANGLES.toLocaleString()}，请先在建模软件里减面。`);
  }
  let textures = 0;
  for (const decoded of cache.values()) if (decoded) textures += 1;
  return {
    geometry: {
      positions: Float32Array.from(out.positions),
      uvs: out.hasUvs ? Float32Array.from(out.uvs) : null,
      vertexColors: out.hasColors ? Uint8Array.from(out.colors) : null,
      materials: Uint16Array.from(out.materials),
      triangleCount: out.materials.length,
    },
    materials,
    textures,
  };
}

/* -------------------------------------------------------------------------- *
 * MagicaVoxel
 * -------------------------------------------------------------------------- */

/**
 * Read every chunk of a `.vox` into one sparse voxel model.
 *
 * A file may hold several models; they are merged into the union of their
 * grids, which is what a viewer would show and what someone who exported a
 * multi-part figure means by "the model".
 *
 * Palette entries arrive as one little-endian word per colour, so the red
 * channel is the low byte.
 */
function readVoxChunks(chunks: { size: { x: number; y: number; z: number }; data: Uint8Array; palette: number[] }[]): SparseVoxels {
  const usable = chunks.filter((chunk) => chunk?.data && chunk.size);
  if (usable.length === 0) throw new Error("这个 .vox 文件里没有体素数据。");
  const size = {
    x: Math.max(...usable.map((chunk) => chunk.size.x)),
    y: Math.max(...usable.map((chunk) => chunk.size.y)),
    z: Math.max(...usable.map((chunk) => chunk.size.z)),
  };
  const total = usable.reduce((sum, chunk) => sum + chunk.data.length / 4, 0);
  const cells = new Uint16Array(total * 3);
  const colors = new Uint8Array(total * 3);
  let count = 0;
  for (const chunk of usable) {
    for (let at = 0; at + 3 < chunk.data.length; at += 4) {
      const palette = chunk.palette[chunk.data[at + 3]] ?? 0xffffffff;
      cells[count * 3] = chunk.data[at];
      cells[count * 3 + 1] = chunk.data[at + 1];
      cells[count * 3 + 2] = chunk.data[at + 2];
      colors[count * 3] = palette & 0xff;
      colors[count * 3 + 1] = (palette >> 8) & 0xff;
      colors[count * 3 + 2] = (palette >> 16) & 0xff;
      count += 1;
    }
  }
  return { size, cells: cells.subarray(0, count * 3), colors: colors.subarray(0, count * 3), count };
}

/* -------------------------------------------------------------------------- *
 * The front door
 * -------------------------------------------------------------------------- */

/**
 * Parse a model file into a Three.js scene.
 *
 * The loaders are imported on demand rather than at module scope. Together they
 * are a few hundred kilobytes -- the FBX one alone carries a whole binary
 * parser and an inflate -- and nobody who never opens this tool should be
 * downloading any of it, let alone all six for the one format they picked.
 */
async function parseScene(extension: string, buffer: ArrayBuffer, text: () => Promise<string>): Promise<Object3D> {
  if (extension === "glb" || extension === "gltf") {
    const { GLTFLoader } = await import("three/examples/jsm/loaders/GLTFLoader.js");
    return (await new GLTFLoader().parseAsync(buffer, "")).scene;
  }
  if (extension === "fbx") {
    const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
    return new FBXLoader().parse(buffer, "") as Object3D;
  }
  if (extension === "obj") {
    const { OBJLoader } = await import("three/examples/jsm/loaders/OBJLoader.js");
    return new OBJLoader().parse(await text());
  }
  if (extension === "stl") {
    const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
    return new Mesh(new STLLoader().parse(buffer), new MeshStandardMaterial());
  }
  if (extension === "ply") {
    const { PLYLoader } = await import("three/examples/jsm/loaders/PLYLoader.js");
    const geometry = new PLYLoader().parse(buffer);
    geometry.computeVertexNormals();
    return new Mesh(geometry, new MeshStandardMaterial({ vertexColors: geometry.hasAttribute("color") }));
  }
  throw new Error(`不支持的文件格式 .${extension}，可用：${MODEL_EXTENSIONS.join(" / ")}。`);
}

/**
 * Read a picked file.
 *
 * Loader failures are rewritten in the UI's language: three throws things like
 * "Unexpected token < in JSON" for a mislabelled file, which tells a user
 * nothing they can act on.
 */
export async function loadModelFile(file: File): Promise<LoadedModel> {
  const extension = extensionOf(file.name);
  const buffer = await file.arrayBuffer();

  if (extension === "vox") {
    const { VOXLoader } = await import("three/examples/jsm/loaders/VOXLoader.js");
    const chunks = new VOXLoader().parse(buffer) as unknown as { size: { x: number; y: number; z: number }; data: Uint8Array; palette: number[] }[];
    if (!Array.isArray(chunks)) throw new Error("无法解析这个 .vox 文件，请确认它是 MagicaVoxel 150 版格式。");
    const voxels = readVoxChunks(chunks);
    return {
      name: file.name,
      geometry: null,
      materials: [],
      voxels,
      // MagicaVoxel is Z-up, and its own grid is the resolution that reproduces
      // it block for block.
      upAxis: "z",
      nativeResolution: voxels.size.z,
      triangleCount: 0,
      size: [voxels.size.x, voxels.size.y, voxels.size.z],
      textures: 0,
    };
  }

  let scene: Object3D;
  try {
    scene = await parseScene(extension, buffer, () => file.text());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`无法读取该模型（.${extension || "?"}）：${detail}`);
  }

  const { geometry, materials, textures } = collectScene(scene);
  const box = new Box3().setFromObject(scene);
  const extent = box.getSize(new Vector3());
  return {
    name: file.name,
    geometry,
    materials,
    voxels: null,
    // glTF and FBX are Y-up by definition; OBJ, STL and PLY have no convention
    // at all, and Y-up is the guess three itself makes.
    upAxis: "y",
    nativeResolution: null,
    triangleCount: geometry.triangleCount,
    size: [extent.x, extent.y, extent.z],
    textures,
  };
}
