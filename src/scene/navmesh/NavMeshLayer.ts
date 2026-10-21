// 中文：导航网格（UGCN/1 三角形集）的填充与线框展示层。
import { BufferAttribute, BufferGeometry, Color, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial, Scene } from "three";

const UGCN_HEADER_SIZE = 16;
const UGCN_RECORD_STRIDE = 44;

// 中文：解析 UGCN 二进制并构建可切换显隐的导航网格。
export class NavMeshLayer {
  private fill: Mesh | null = null;
  private lines: LineSegments | null = null;

  constructor(private readonly scene: Scene) {}

  // 中文：解析 UGCN 头与三角形记录，生成填充/线框。
  load(buffer: ArrayBuffer): void {
    this.dispose();
    const view = new DataView(buffer);
    if (buffer.byteLength < UGCN_HEADER_SIZE) throw new Error("UGCN artifact is truncated");
    const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
    const version = view.getUint16(4, true);
    const headerSize = view.getUint16(6, true);
    const count = view.getUint32(8, true);
    const stride = view.getUint32(12, true);
    if (magic !== "UGCN" || version !== 1 || headerSize !== UGCN_HEADER_SIZE || stride !== UGCN_RECORD_STRIDE || buffer.byteLength !== headerSize + count * stride) {
      throw new Error("Unsupported UGCN/1 header");
    }
    const positions = new Float32Array(count * 9);
    for (let triangle = 0; triangle < count; triangle += 1) {
      for (let position = 0; position < 9; position += 1) {
        positions[triangle * 9 + position] = view.getFloat32(UGCN_HEADER_SIZE + triangle * stride + position * 4, true);
      }
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(positions, 3));
    geometry.computeBoundingSphere();
    const fillMaterial = new MeshBasicMaterial({ color: new Color("#36a6a2"), transparent: true, opacity: 0.28, depthWrite: false, side: 2 });
    const lineMaterial = new LineBasicMaterial({ color: new Color("#9ce6d0"), transparent: true, opacity: 0.72 });
    this.fill = new Mesh(geometry, fillMaterial);
    this.lines = new LineSegments(new BufferGeometry().copy(geometry), lineMaterial);
    this.fill.visible = false;
    this.lines.visible = false;
    this.scene.add(this.fill, this.lines);
  }

  setVisible(visible: boolean): void {
    if (this.fill) this.fill.visible = visible;
    if (this.lines) this.lines.visible = visible;
  }

  get available(): boolean { return this.fill !== null; }

  dispose(): void {
    [this.fill, this.lines].forEach((object) => {
      if (!object) return;
      this.scene.remove(object);
      object.geometry.dispose();
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      materials.forEach((material) => material.dispose());
    });
    this.fill = null;
    this.lines = null;
  }
}
