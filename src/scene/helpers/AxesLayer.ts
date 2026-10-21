// 中文：坐标轴辅助层（红/绿/蓝三轴）。
import { AxesHelper, Scene } from "three";

// 中文：坐标轴辅助对象的创建/显隐/释放。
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
