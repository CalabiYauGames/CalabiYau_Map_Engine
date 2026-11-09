/*
将一段文字（支持换行）栅格化为矩形数组返回
*/

import { buildPixelData, PixelData } from "./computeText";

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
