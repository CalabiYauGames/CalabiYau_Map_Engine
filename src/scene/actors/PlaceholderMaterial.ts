import { MeshLambertMaterial, type Texture } from "three";

/**
 * The material every opaque surface shares when it has no texture.
 *
 * Actors carry the map's real paint colour per instance, so the material stays
 * white and lets `BatchedMesh.setColorAt` tint it. Leaving `vertexColors` off is
 * deliberate: three.js already defines USE_COLOR in the fragment stage for
 * instanced colours, while turning it on would also enable the vertex-stage
 * `color` attribute that this geometry does not have and multiply every
 * instance to black.
 */
export function createPlaceholderMaterial(map: Texture | null = null): MeshLambertMaterial {
  return new MeshLambertMaterial({
    color: 0xffffff,
    vertexColors: false,
    map,
  });
}

/**
 * The material for actors the game does not draw as solid surfaces.
 *
 * Air walls dominate this group -- 18,555 of the target map's 18,825
 * translucent instances -- and their material sets `AlphaScale` to 0.2, so the
 * batch adopts that as its single opacity. Depth writes are off: these volumes
 * must not occlude the structures they enclose.
 */
export function createTranslucentMaterial(map: Texture | null = null): MeshLambertMaterial {
  return new MeshLambertMaterial({
    color: 0xffffff,
    vertexColors: false,
    transparent: true,
    opacity: TRANSLUCENT_OPACITY,
    depthWrite: false,
    map,
  });
}

export const TRANSLUCENT_OPACITY = 0.2;
