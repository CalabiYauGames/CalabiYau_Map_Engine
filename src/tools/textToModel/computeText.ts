/*
转换主逻辑
*/

import { textToRects } from "./textToRects";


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
