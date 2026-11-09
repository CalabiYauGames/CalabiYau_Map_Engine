/**
 * 文字摆放的对外契约。
 *
 * 这里只定义 UI 与摆放逻辑之间的边界，不放具体实现：
 * 界面把用户设置整理成 `TextPlacementRequest`，调用 `placeTextModel`，
 * 再把返回的 `TextPlan` 用于预览、统计和底部的生成按钮。
 *
 * `placeTextModel` 按 `mode` 选择拼法，完整契约如下：
 * 1. 校验 `origin`、`depth`、`grid` 能否容纳 `pixelData` 与 `size`，不能容纳时抛出
 *    `Error`（消息会直接显示在弹窗里）；
 * 2. 按 `mode` 选择图元：`block` 逐像素放整格方块；`plate` 每个合并矩形
 *    放一块斜板（`PLATE_ITEM_ID`），按 `size` 缩放到实际宽高，并写成完整浮点变换
 *    （原生 mode 2）；
 * 3. 按 `orientation` / `flipHorizontal` 把文字像素或矩形映射到地图格；
 * 4. 用 `palette` + `color` + `mapping` 解算方块与染料；
 * 5. 返回批次、块数、占用范围，以及可选的预览与统计字段。
 */

// 中文：文字摆放契约——UI 输入类型、输出方案类型与摆放入口。

import type { ActorBatch } from "../../data/compileInWorker";
import type { MapGrid } from "../../data/mapGrid";
import { solveBest, unionReachableRange, type ChosenPixel, type PaintCandidate, type Rgb, type ToneMapping } from "../imageMap/paintFormula";
import { PLATE_AIM, PLATE_ITEM_ID, PLATE_THICKNESS, plateCentre, plateScale } from "../imageMap/plate";
import { cellFor, type Orientation } from "../imageMap/planImage";
import type { PixelData, Rect } from "./textToRects";

/** 文字生成的拼法。 */
// 中文：拼法：逐像素整格方块，或每个合并矩形一块斜板。
export type TextBuildMode = "block" | "plate";

/** 界面交给摆放逻辑的全部输入。 */
// 中文：文字摆放请求。
export interface TextPlacementRequest {
  /** `textToRects` 的结果：合并后的矩形、画布宽高。 */
  pixelData: PixelData;
  /**
   * 使用哪种图元：
   * - `block`：每个不透明文字像素放一个整格方块；
   * - `plate`：`pixelData.data` 里每个合并矩形放一块斜板（物品 7），
   *   使用完整浮点变换（原生 mode 2）。此时 `blocks` 应等于矩形数量。
   */
  mode: TextBuildMode;
  /**
   * `plate` 模式下的成品实际宽高（格），位于文字平面内。
   * 每个合并矩形按 `size.width / pixelData.width` 与
   * `size.height / pixelData.height` 缩放；`block` 模式忽略此字段。
   */
  size: { width: number; height: number };
  /** 文字所在平面：两面墙或地面。 */
  orientation: Orientation;
  /** 文字左下角（平铺时为最小角）所在的格坐标。 */
  origin: { x: number; y: number; z: number };
  /**
   * 沿文字平面法线伸出的格数。
   * `block` 模式必须是整数层数；`plate` 模式支持小数，作为斜板的厚度缩放，
   * 不增加矩形数量。
   */
  depth: number;
  /** 从墙的另一面看时镜像列。 */
  flipHorizontal: boolean;
  /** 允许使用的方块，按优先顺序排列。`plate` 模式下只有斜板。 */
  palette: readonly PaintCandidate[];
  /** 文字的目标颜色，染料由摆放逻辑反解。 */
  color: Rgb;
  /** 目标颜色超出方块可染范围时的处理方式。 */
  mapping: ToneMapping;
  /** 目标地图的可建造网格，用于边界校验。 */
  grid: MapGrid;
}

/**
 * 摆放逻辑返回给界面的结果。
 *
 * `batch` 直接交给 `runGenerator`，因此可以是紧凑方块、拉伸盒或两者的组合。
 * 预览与统计字段都是可选的：没有 `preview` 时界面会用 `pixelData` 的矩形
 * 画一个“文字轮廓”，没有统计字段时对应行不显示。
 */
// 中文：文字摆放方案。
export interface TextPlan {
  /** 写入地图的批次；可以只有一个，也可以按记录模式拆成多个。 */
  batch: ActorBatch | ActorBatch[];
  /** 实际放置的方块（或演员）数；为 0 时底部按钮禁用。 */
  blocks: number;
  /** 在世界中占据的尺寸（格），供统计行显示。 */
  span: { x: number; y: number; z: number };
  /**
   * 可选的成品预览，RGBA 字节，尺寸与 `previewWidth × previewHeight` 一致。
   * 使用普通 `ArrayBuffer`，可直接传给 `ImageData`。
   */
  preview?: Uint8ClampedArray<ArrayBuffer>;
  previewWidth?: number;
  previewHeight?: number;
  /** 可选的各物品用量，用于“用色”列表。 */
  mix?: { itemId: number; count: number }[];
  /** 可选：成品与目标色的平均单通道误差，0–255。 */
  meanError?: number;
  /** 可选：目标色超出可达范围而被迫裁剪的方块数。 */
  clipped?: number;
  /** 可选：调色板整体可达的亮度区间，0–255。 */
  reachable?: [number, number];
}

/**
 * 把栅格化的文字放进地图。
 *
 * 同步函数即可：文字量远小于模型体素化，界面会在输入停顿后直接调用。
 * 失败时抛出 `Error`，错误消息会原样显示在弹窗的预览区。
 */
// 中文：摆放入口——按拼法分派到整格方块或缩放斜板。
export function placeTextModel(request: TextPlacementRequest): TextPlan {
  assertCanvas(request.pixelData);
  return request.mode === "plate" ? placeTextPlates(request) : placeTextBlocks(request);
}

// 中文：斜板拼法——每个合并矩形一块按实际尺寸缩放的斜板。
function placeTextPlates(request: TextPlacementRequest): TextPlan {
  assertPlatePlacement(request);

  const { pixelData, orientation, origin, size, depth, flipHorizontal, palette, color, mapping } = request;
  const { data, width, height } = pixelData;
  const span = sizeTransform(size.width, size.height, depth, orientation);
  if (data.length === 0) return { batch: [], blocks: 0, span };

  const plate = palette.find((candidate) => candidate.itemId === PLATE_ITEM_ID);
  if (!plate) throw new Error(`斜板模式需要调色板包含斜板（物品 ${PLATE_ITEM_ID}）。`);
  const { solved, range, errorSum } = solveText([plate], color, mapping);

  // Image pixels are square tiles in the target plane; a merged rectangle spans
  // several of them and becomes one plate sized to that full extent.
  const tileWidth = size.width / width;
  const tileHeight = size.height / height;
  // The plate face is 1x1 m at scale 1 but only 0.25 m thick, so `depth` (in
  // cells, i.e. metres) has to be divided by the base thickness.
  const thickness = depth / PLATE_THICKNESS;
  const rotation = [...PLATE_AIM[orientation].rotation] as [number, number, number];

  // `PlateBatch` shares one scale, so rectangles with the same pixel size share
  // a batch; merged rectangles of other sizes get their own.
  const groups = new Map<string, { columns: number; rows: number; positions: number[] }>();
  const preview = new Uint8ClampedArray(width * height * 4);
  for (const rect of data) {
    const { x1, x2, y1, y2 } = rect;
    const columns = x2 - x1;
    const rows = y2 - y1;
    // Image row 0 is the top row, while every orientation counts the vertical
    // axis upwards from the anchor, so the row has to be flipped.
    const column = flipHorizontal ? width - (x1 + x2) / 2 : (x1 + x2) / 2;
    const row = height - (y1 + y2) / 2;
    const centre = plateCentre(orientation, origin, column * tileWidth, row * tileHeight, depth);

    const key = `${columns}x${rows}`;
    let group = groups.get(key);
    if (!group) {
      group = { columns, rows, positions: [] };
      groups.set(key, group);
    }
    group.positions.push(centre[0], centre[1], centre[2]);
  }
  fillPreview(preview, data, width, solved.rendered);

  const batch: ActorBatch[] = [];
  for (const group of groups.values()) {
    const count = group.positions.length / 3;
    const colors = new Float32Array(count * 3);
    const itemIds = new Uint16Array(count);
    for (let index = 0; index < count; index += 1) {
      colors[index * 3] = solved.input[0];
      colors[index * 3 + 1] = solved.input[1];
      colors[index * 3 + 2] = solved.input[2];
      itemIds[index] = PLATE_ITEM_ID;
    }
    batch.push({
      kind: "plates",
      positions: Float32Array.from(group.positions),
      colors,
      itemIds,
      scale: plateScale(orientation, group.columns * tileWidth, group.rows * tileHeight, thickness),
      rotation,
    });
  }

  return {
    batch,
    blocks: data.length,
    span,
    preview,
    previewWidth: width,
    previewHeight: height,
    mix: [{ itemId: PLATE_ITEM_ID, count: data.length }],
    meanError: errorSum / 3,
    clipped: solved.clipped ? data.length : 0,
    reachable: range,
  };
}

// 中文：整格方块拼法——每个不透明像素按 depth 层放置紧凑方块。
function placeTextBlocks(request: TextPlacementRequest): TextPlan {
  const { pixelData, orientation, origin, depth, flipHorizontal, palette, color, mapping } = request;
  const { data, width, height } = pixelData;
  const span = assertBlockPlacement(request);
  if (data.length === 0) return { batch: [], blocks: 0, span };

  const { solved, range, errorSum } = solveText(palette, color, mapping);

  let pixels = 0;
  for (const rect of data) pixels += (rect.x2 - rect.x1) * (rect.y2 - rect.y1);
  const blocks = pixels * depth;

  const cells = new Uint16Array(blocks * 3);
  const colors = new Float32Array(blocks * 3);
  const itemIds = new Uint16Array(blocks);
  let index = 0;
  for (const rect of data) {
    for (let row = rect.y1; row < rect.y2; row += 1) {
      for (let column = rect.x1; column < rect.x2; column += 1) {
        // Mirror before mapping, exactly like the picture-to-blocks path.
        const placed = cellFor(
          orientation,
          origin,
          flipHorizontal ? width - 1 - column : column,
          row,
          height,
        );
        for (let layer = 0; layer < depth; layer += 1) {
          const [x, y, z] = layerCell(orientation, placed, layer);
          cells[index * 3] = x;
          cells[index * 3 + 1] = y;
          cells[index * 3 + 2] = z;
          colors[index * 3] = solved.input[0];
          colors[index * 3 + 1] = solved.input[1];
          colors[index * 3 + 2] = solved.input[2];
          itemIds[index] = solved.itemId;
          index += 1;
        }
      }
    }
  }

  const preview = new Uint8ClampedArray(width * height * 4);
  fillPreview(preview, data, width, solved.rendered);

  return {
    batch: { kind: "blocks", cells, colors, itemIds, rotation: 0 },
    blocks,
    span,
    preview,
    previewWidth: width,
    previewHeight: height,
    mix: [{ itemId: solved.itemId, count: blocks }],
    meanError: errorSum / 3,
    clipped: solved.clipped ? blocks : 0,
    reachable: range,
  };
}

// 中文：文字画布必须是正整数尺寸。
function assertCanvas(pixelData: PixelData): void {
  if (!Number.isInteger(pixelData.width) || !Number.isInteger(pixelData.height)
    || pixelData.width < 1 || pixelData.height < 1) {
    throw new Error("文字画布尺寸必须是不小于 1 的整数。");
  }
}

// 中文：锚点与占用范围必须落在地图网格内。
function assertBounds(
  origin: { x: number; y: number; z: number },
  span: { x: number; y: number; z: number },
  grid: MapGrid,
  integerOrigin: boolean,
): void {
  const axes: [keyof MapGrid, string][] = [["x", "X"], ["y", "Y"], ["z", "Z"]];
  for (const [axis, label] of axes) {
    const start = origin[axis];
    if (!Number.isFinite(start) || start < 0) {
      throw new Error(`${label} 起点必须是不小于 0 的数值。`);
    }
    if (integerOrigin && !Number.isInteger(start)) {
      throw new Error(`${label} 起点必须是整数。`);
    }
    if (start + span[axis] > grid[axis] + 1e-6) {
      throw new Error(
        `超出地图边界：${label} 需要 ${start.toFixed(2)} – ${(start + span[axis]).toFixed(2)} 格，地图只有 0 – ${grid[axis]}。`,
      );
    }
  }
}

// 中文：斜板摆放的输入校验——尺寸、厚度、锚点与地图边界。
function assertPlatePlacement(request: TextPlacementRequest): void {
  const { size, depth, orientation, origin, grid } = request;
  if (!Number.isFinite(size.width) || !Number.isFinite(size.height) || size.width <= 0 || size.height <= 0) {
    throw new Error("成品尺寸必须大于 0。");
  }
  if (!Number.isFinite(depth) || depth <= 0) {
    throw new Error("厚度必须大于 0。");
  }
  assertBounds(origin, sizeTransform(size.width, size.height, depth, orientation), grid, false);
}

// 中文：方块摆放的输入校验——厚度是整数层数，锚点必须是整格。
function assertBlockPlacement(request: TextPlacementRequest): { x: number; y: number; z: number } {
  const { pixelData, depth, orientation, origin, grid } = request;
  if (!Number.isInteger(depth) || depth < 1) {
    throw new Error("方块模式的厚度必须是不小于 1 的整数。");
  }
  const span = sizeTransform(pixelData.width, pixelData.height, depth, orientation);
  assertBounds(origin, span, grid, true);
  return span;
}

// 中文：反解目标色的染料，并给出可复用的统计量。
function solveText(
  candidates: readonly PaintCandidate[],
  color: Rgb,
  mapping: ToneMapping,
): { solved: ChosenPixel; range: [number, number]; errorSum: number } {
  if (candidates.length === 0) throw new Error("至少要选择一种方块。");
  const range = unionReachableRange(candidates);
  const solved = solveBest(candidates, color, mapping, range);
  const errorSum = Math.abs(solved.rendered[0] - color[0])
    + Math.abs(solved.rendered[1] - color[1])
    + Math.abs(solved.rendered[2] - color[2]);
  return { solved, range, errorSum };
}

// 中文：把合并矩形填进 RGBA 预览，透明像素保持 0。
function fillPreview(
  preview: Uint8ClampedArray<ArrayBuffer>,
  data: readonly Rect[],
  width: number,
  rendered: Rgb,
): void {
  for (const rect of data) {
    for (let row = rect.y1; row < rect.y2; row += 1) {
      for (let column = rect.x1; column < rect.x2; column += 1) {
        const at = (row * width + column) * 4;
        preview[at] = rendered[0];
        preview[at + 1] = rendered[1];
        preview[at + 2] = rendered[2];
        preview[at + 3] = 255;
      }
    }
  }
}

// 中文：沿文字平面正法线把整格方块推出一层。
function layerCell(
  orientation: Orientation,
  cell: [number, number, number],
  layer: number,
): [number, number, number] {
  if (orientation === "wall-xz") return [cell[0], cell[1] + layer, cell[2]];
  if (orientation === "wall-yz") return [cell[0] + layer, cell[1], cell[2]];
  return [cell[0], cell[1], cell[2] + layer];
}

function sizeTransform(width: number, height: number, depth: number, orientation: Orientation): {x:number,y:number,z:number}{
  if (orientation === "wall-xz") {
    return { x: width, y: depth, z: height };
  }
  else if (orientation === "wall-yz") {
    return { x: depth, y: width, z: height };
  }
  else {
    return { x: width, y: height, z: depth };
  }
}
