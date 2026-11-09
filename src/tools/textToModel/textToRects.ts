/*
将一段文字（支持换行）栅格化为矩形数组返回
*/

export interface Rect{
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface PixelData{
  data: Rect[],
  width: number,
  height: number
}

export function buildPixelData(input: boolean[], width: number, height: number): PixelData{
  const rects = booleanArrayToRects(input, width, height);
  return {data:mergeRects(rects),width,height};
}

function booleanArrayToRects(input:boolean[],width:number,height:number):Rect[] {
  const toRect: Rect[] = [];
  for (let i = 0; i < height; i++){
    for (let j = 0; j < width; j++){
      if (input[i * width + j]) {
        toRect.push({ x1: j, y1: i, x2: j+1, y2: i+1 });
      }
    }
  }
  return toRect;
}

export function computeText(texts: string) {
  for (const text of texts) {
    const rect = textToRects(text);
  }
}

function mergeRects(rects: Rect[], lot: number = 0): Rect[] {
  let change = 1;
  while (change) {
    let re: Rect[] = [];
    const discard: Set<number> = new Set;
    change = 0;
    for (let i = 0; i < rects.length; i++){
      if (discard.has(i)) continue;
      discard.add(i);
      let a = rects[i];
      for (let j = i + 1; j < rects.length; j++){
        if (discard.has(j)) continue;
        if (canMerge(a, rects[j], lot)) {
          a = union(a, rects[j]);
          discard.add(j);
          change = 1;
        }
      }
      re.push(a);
    }
    rects = re;
  }
  return rects;
}

function canMerge(rect1: Rect, rect2: Rect, lot: number):boolean {
  const canX = (rect1.x1 === rect2.x2 || rect1.x2 === rect2.x1) &&
    Math.abs(rect1.y1 - rect2.y1) <= lot && Math.abs(rect1.y2 - rect2.y2) <= lot;
  const canY = (rect1.y1 === rect2.y2 || rect1.y2 === rect2.y1) &&
    Math.abs(rect1.x1 - rect2.x1) <= lot && Math.abs(rect1.x2 - rect2.x2) <= lot;
  return canX || canY;
}

function union(rect1: Rect, rect2: Rect): Rect{
  return {
    x1: Math.min(rect1.x1, rect2.x1), x2: Math.max(rect1.x2, rect2.x2),
    y1: Math.min(rect1.y1, rect2.y1), y2: Math.max(rect1.y2, rect2.y2)
  }
}


export function textToRects(text:string, font = '24px sans-serif', color = '#000'):PixelData{
  const imagedata = rasterizeText(text, font, color);
  const { data, width, height } = imagedata;
  let pixel: boolean[] = [];
  for (let i = 0; i < width*height; i++){
    const a = data[i*4+3];
    pixel.push(a > 128);
  }
  return buildPixelData(pixel, width, height);
}

function rasterizeText(
  text: string,
  font = '24px sans-serif',
  color = '#000'
): ImageData {
  const pad = 4; // 留点边距，避免抗锯齿像素被裁掉
  const measureCanvas = document.createElement('canvas');
  const mctx = measureCanvas.getContext('2d')!;
  mctx.font = font;
  if (text.length === 0) {
    // One transparent pixel is enough for an empty input; callers test the mask.
    measureCanvas.width = 1;
    measureCanvas.height = 1;
    return mctx.getImageData(0, 0, 1, 1);
  }

  // 中文：按换行拆分，逐行测量后合成一张多行文字画布。
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const probe = mctx.measureText("M");
  let width = 0;
  let ascent = probe.actualBoundingBoxAscent;
  let descent = probe.actualBoundingBoxDescent;
  for (const line of lines) {
    const metrics = mctx.measureText(line);
    width = Math.max(width, metrics.width);
    ascent = Math.max(ascent, metrics.actualBoundingBoxAscent);
    descent = Math.max(descent, metrics.actualBoundingBoxDescent);
  }
  const lineHeight = Math.max(1, Math.ceil((ascent + descent) * 1.2));
  const canvasWidth = Math.max(1, Math.ceil(width) + pad * 2);
  const canvasHeight = Math.max(
    1,
    Math.ceil(ascent + descent + lineHeight * (lines.length - 1)) + pad * 2,
  );

  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.font = font;
  ctx.fillStyle = color;
  ctx.textBaseline = 'alphabetic';
  lines.forEach((line, index) => {
    ctx.fillText(line, pad, pad + ascent + index * lineHeight);
  });

  return ctx.getImageData(0, 0, canvasWidth, canvasHeight);
}
