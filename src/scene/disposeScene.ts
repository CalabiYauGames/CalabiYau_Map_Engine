import type { Object3D } from "three";

export function disposeObject(object: Object3D): void {
  object.traverse((node) => {
    const mesh = node as unknown as { geometry?: { dispose(): void }; material?: { dispose(): void } | { dispose(): void }[] };
    mesh.geometry?.dispose();
    if (Array.isArray(mesh.material)) mesh.material.forEach((material) => material.dispose());
    else mesh.material?.dispose();
  });
}
