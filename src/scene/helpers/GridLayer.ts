import { GridHelper, Scene } from "three";

export class GridLayer {
  private readonly grid = new GridHelper(256, 256, 0x526574, 0x26313b);

  constructor(scene: Scene) {
    this.grid.position.y = -0.005;
    scene.add(this.grid);
  }

  setVisible(value: boolean): void { this.grid.visible = value; }
  dispose(): void {
    this.grid.parent?.remove(this.grid);
    this.grid.geometry.dispose();
    const materials = Array.isArray(this.grid.material) ? this.grid.material : [this.grid.material];
    materials.forEach((material) => material.dispose());
  }
}
