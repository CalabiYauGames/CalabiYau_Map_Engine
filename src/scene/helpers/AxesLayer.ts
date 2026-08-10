import { AxesHelper, Scene } from "three";

export class AxesLayer {
  private readonly axes = new AxesHelper(12);
  constructor(scene: Scene) { scene.add(this.axes); }
  setVisible(value: boolean): void { this.axes.visible = value; }
  dispose(): void {
    this.axes.parent?.remove(this.axes);
    this.axes.geometry.dispose();
    const materials = Array.isArray(this.axes.material) ? this.axes.material : [this.axes.material];
    materials.forEach((material) => material.dispose());
  }
}
