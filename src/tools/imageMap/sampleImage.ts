/**
 * Decode an image file and resample it to the block grid.
 *
 * The browser-only half of the tool. `createImageBitmap` does the decode and,
 * given the target size, the downscale as well -- a proper filtered reduction
 * rather than the nearest-neighbour a raw `drawImage` at 1/20 scale would give,
 * which matters because one block is one pixel and aliasing here is aliasing in
 * the finished wall.
 */

// 中文：图片解码与重采样——依赖浏览器的 createImageBitmap 做高质量缩放。

// 中文：重采样后的像素数据及其尺寸。
export interface SampledImage {
  pixels: Uint8ClampedArray;
  width: number;
  height: number;
}

// 中文：原始图片文件及其位图、对象 URL 与文件名。
export interface SourceImage {
  bitmap: ImageBitmap;
  width: number;
  height: number;
  /** Object URL for the original file, for the side-by-side preview. */
  url: string;
  name: string;
}

const MAX_SOURCE_PIXELS = 64 * 1024 * 1024;

/** Decode a picked file, keeping the full-resolution bitmap for resampling. */
// 中文：解码用户选中的图片，并保留全分辨率位图供重采样。
export async function loadSourceImage(file: File): Promise<SourceImage> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error("无法解码该图片，请改用 PNG / JPEG / WebP 等常见格式。");
  }
  if (bitmap.width * bitmap.height > MAX_SOURCE_PIXELS) {
    bitmap.close();
    throw new Error("图片过大，请先缩小到 6400 万像素以内。");
  }
  return { bitmap, width: bitmap.width, height: bitmap.height, url: URL.createObjectURL(file), name: file.name };
}

// 中文：释放位图与对象 URL，避免内存泄漏。
export function releaseSourceImage(image: SourceImage | null): void {
  if (!image) return;
  image.bitmap.close();
  URL.revokeObjectURL(image.url);
}

function createCanvas(width: number, height: number): { canvas: HTMLCanvasElement | OffscreenCanvas; context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D } {
  if (typeof OffscreenCanvas === "function") {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (context) return { canvas, context };
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("当前浏览器无法创建 2D 画布，图片转换不可用。");
  return { canvas, context };
}

/**
 * Resample to exactly `width x height`.
 *
 * Aspect ratio is deliberately not preserved here: the caller decides the block
 * grid, and a wall that is 40 x 30 blocks should use all of it. `fitAspect` in
 * the planner is what keeps the two in step when the user asks it to.
 */
// 中文：重采样到精确的 width×height；比例由调用方决定。
export async function sampleImage(source: SourceImage, width: number, height: number): Promise<SampledImage> {
  const resized = await createImageBitmap(source.bitmap, {
    resizeWidth: width,
    resizeHeight: height,
    resizeQuality: "high",
  });
  try {
    const { context } = createCanvas(width, height);
    context.clearRect(0, 0, width, height);
    context.drawImage(resized as unknown as CanvasImageSource, 0, 0, width, height);
    const data = context.getImageData(0, 0, width, height);
    return { pixels: data.data, width, height };
  } finally {
    resized.close();
  }
}
