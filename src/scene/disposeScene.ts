import type { Object3D } from "three";

// 中文：递归释放对象树下所有网格的几何体与材质。
export function disposeObject(object: Object3D): void {
  object.traverse((node) => {
    const mesh = node as unknown as { geometry?: { dispose(): void }; material?: { dispose(): void } | { dispose(): void }[] };
    mesh.geometry?.dispose();
    if (Array.isArray(mesh.material)) mesh.material.forEach((material) => material.dispose());
    else mesh.material?.dispose();
  });
}
