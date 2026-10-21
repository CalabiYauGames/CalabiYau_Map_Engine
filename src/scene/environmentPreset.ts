// 中文：天空/地面预设到场景坐标的换算（太阳方向、贴图重复次数）。

/**
 * What a sky or ground preset means in the viewport's own coordinates.
 *
 * The arithmetic is kept out of the renderer so it can be checked against the
 * cell space it is derived from rather than against a screenshot: the ground is
 * placed by the same rule that puts a block in a cell, and the sun's direction
 * is Unreal's rotator carried through the same basis change every actor's
 * transform goes through.
 */

import type { Footprint } from "../data/mapGrid";

const DEG2RAD = Math.PI / 180;

/**
 * Which way one of the game's suns shines, in scene axes.
 *
 * Unreal's forward vector for `FRotator(pitch, yaw, roll)` is the first column
 * of its rotation matrix -- roll spins a light about its own beam and so cannot
 * move it -- and the scene basis is `[-X, Z, -Y]`, the same one
 * `editor/transform.ts` carries every actor location through.
 *
 * The result points the way the light travels, so a directional light is placed
 * at its negation: three shines from `position` towards the origin.
 */
// 中文：由 Unreal 旋转器求太阳行进方向（场景轴系），与 actors 变换共用同一基变换。
export function sunDirection(rotation: readonly [number, number, number]): [number, number, number] {
  const [pitch, yaw] = rotation;
  const cp = Math.cos(pitch * DEG2RAD);
  const forward = [cp * Math.cos(yaw * DEG2RAD), cp * Math.sin(yaw * DEG2RAD), Math.sin(pitch * DEG2RAD)];
  return [-forward[0], forward[2], -forward[1]];
}

/** Where the ground plane stands and how far it reaches, in scene metres. */
export type { Footprint } from "../data/mapGrid";

/**
 * How many times a texture repeats over the ground, given how it is tiled.
 *
 * **`DiffusUV` is metres per repeat, not a repeat count over the footprint.**
 * The first reading of it was the other one, on the argument that
 * `SM_GroudType` is a one-metre box with UV 0..1 that the construction script
 * scales to the map -- true, and it does not follow, because a ground material
 * of this kind drives its UV from world position rather than from the mesh's.
 * What settles it is the picture: four repeats over a 128 m map is a 512-pixel
 * texture stretched across 32 metres, which is eight texels to the metre, and
 * the grass came out as flat colour with no blade in it anywhere -- while the
 * game's own screenshot has blades and small stones a few centimetres across
 * beside a one-metre block.
 *
 * The corroboration is that the water already knew: its caustics are quoted in
 * `tileMetres` and the value is **4**, the same number `DiffusUV` carries. Two
 * layers of the same ground, authored by the same hand, at the same scale.
 */
// 中文：由地面尺寸与“每重复米数”求出 UV 重复次数。
export function surfaceRepeats(footprint: Footprint, tile: readonly [number, number] | number[]): [number, number] {
  const metresX = tile[0] > 0 ? tile[0] : 1;
  const metresY = tile[1] > 0 ? tile[1] : 1;
  return [footprint.width / metresX, footprint.depth / metresY];
}

/** The same, for the water sheet, whose tiling is one number rather than two. */
// 中文：水面的重复次数（单值平铺）。
export function waterRepeats(footprint: Footprint, tileMetres: number): [number, number] {
  return surfaceRepeats(footprint, [tileMetres, tileMetres]);
}
