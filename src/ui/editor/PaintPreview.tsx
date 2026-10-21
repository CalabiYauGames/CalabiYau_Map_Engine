// 中文：涂装预计效果色块：把染料叠在方块本色上正向计算一次。
import { usePaintSurface } from "../../state/paintBlockStore";
import { applyPaint, clampByte, type Rgb } from "../../tools/imageMap/paintFormula";

/**
 * What a dye will actually look like on this block.
 *
 * The picker shows the value that goes into the file, which is not what the
 * game draws: paint is applied over the block's own colour rather than in place
 * of it, so pure red on a grey structural block reads as a dark red, and any
 * dye at all on the snow cube keeps half of its pale blue. Putting the two
 * swatches side by side is the shortest way to say that -- it is the same
 * arithmetic the image tool inverts, run forwards.
 *
 * It is the block's own colour unlit, like the tool's preview: the map's
 * lighting is the one term neither of them can know.
 */
export function PaintPreview({ itemId, color }: { itemId: number; color: readonly number[] }) {
  const surface = usePaintSurface(itemId);
  const dye: Rgb = [clampByte(color[0]), clampByte(color[1]), clampByte(color[2])];
  const rendered = applyPaint(surface, dye);
  const css = `rgb(${rendered.map(clampByte).join(", ")})`;
  return <span
    className="paint-preview"
    title={`预计效果 ${css}：染色叠在方块本色 rgb(${surface.base.join(", ")}) 上，材质遮罩 ${(surface.mask * 100).toFixed(0)}%`}
  >
    <span className="swatch" style={{ background: css }} aria-hidden="true" />
    <span className="paint-preview-label">预计效果</span>
  </span>;
}
