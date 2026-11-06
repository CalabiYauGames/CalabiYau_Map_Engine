// 中文：染色输入：原有取色器直接选染料；「原色选择」弹框按方块本色选染色后的样子并反解染料。
import { useCallback, useEffect, useRef, useState } from "react";
import { Palette } from "lucide-react";
import { isFiniteFloat32, linearRgb, type LinearRgb } from "../../editor/linearColor";
import { useOptionalPaintSurface } from "../../state/paintBlockStore";
import { applyPaint, solvePaint, type PaintBlockSurface } from "../../tools/imageMap/paintFormula";
import { DyeColorPicker } from "./DyeColorPicker";
import { bytesOfHex, hexOf, hexOfBytes, linearOf } from "./hex";

/**
 * The dye a 原色选择 pick stands for.
 *
 * CalabiYau does not draw the dye, it multiplies the block's own colour by it
 * (`saturate(本色 × (1 − M + M × dye × tint)) + emission`). So on this wheel the
 * pick is how the block should look, and the dye is solved from it -- which is
 * how a grey block gets to white (a dye above 1) or a partly-masked one to
 * black (a negative dye), neither of which the plain picker can express.
 * Without a block there is nothing to solve against and the pick is the dye.
 */
// 中文：原色选择的取值即染色后的样子，按方块本色反解出原始线性染料。
function dyeFor(surface: PaintBlockSurface | null, target: string): LinearRgb {
  return surface ? linearRgb(solvePaint(surface, bytesOfHex(target)).input) : linearOf(target);
}

/** What a dye looks like on the block, as hex; the dye itself without a block. */
function appearanceOf(surface: PaintBlockSurface | null, dye: readonly number[]): string {
  return surface ? hexOfBytes(applyPaint(surface, [dye[0], dye[1], dye[2]])) : hexOf(dye);
}

export function LinearColorInput({
  id,
  color,
  onChange,
  itemId = null,
}: {
  id: string;
  color: readonly number[];
  onChange(color: LinearRgb): void;
  /** The one block this dye lands on, when there is one; 原色选择 solves against it. */
  itemId?: number | null;
}) {
  const surface = useOptionalPaintSurface(itemId);
  const [hex, setHex] = useState(() => hexOf(color));
  const [drafts, setDrafts] = useState(() => color.map(String));
  const [wheelOpen, setWheelOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const closeWheel = useCallback(() => setWheelOpen(false), []);
  /** A 原色选择 drag not yet released: the look picked and the dye it solves to. */
  const [preview, setPreview] = useState<{ target: string; dye: LinearRgb } | null>(null);
  useEffect(() => {
    setHex(hexOf(color));
    setDrafts(color.map(String));
    setPreview(null);
  }, [color[0], color[1], color[2]]);

  const dye = preview?.dye ?? color;
  const target = preview?.target ?? appearanceOf(surface, color);
  const solved = surface ? solvePaint(surface, bytesOfHex(target)) : null;
  const commit = (axis: number): void => {
    const value = drafts[axis].trim() === "" ? NaN : Number(drafts[axis]);
    if (!isFiniteFloat32(value)) return;
    const next = [...color];
    next[axis] = value;
    onChange(linearRgb(next));
  };
  const commitHex = (): void => {
    if (/^#?[0-9a-f]{6}$/i.test(hex.trim())) onChange(linearOf(hex));
  };
  const showPreview = (value: string): void => {
    const next = dyeFor(surface, value);
    setPreview({ target: value, dye: next });
    setHex(hexOf(next));
    setDrafts(next.map(String));
  };
  const revert = (): void => {
    setPreview(null);
    setHex(hexOf(color));
    setDrafts(color.map(String));
  };

  return <>
    <input id={id} className="setting-color" type="color" value={hexOf(dye)}
      title="直接选择染料颜色"
      onChange={(event) => onChange(linearOf(event.target.value))} />
    <input className="setting-number editor-hex" type="text" value={hex} spellCheck={false}
      aria-label="颜色十六进制" aria-invalid={!/^#?[0-9a-f]{6}$/i.test(hex.trim())}
      onChange={(event) => setHex(event.target.value)} onBlur={commitHex}
      onKeyDown={(event) => {
        if (event.key === "Enter") { event.preventDefault(); commitHex(); }
        if (event.key === "Escape") setHex(hexOf(color));
      }} />
    <button
      ref={toggleRef}
      type="button"
      className={`icon-button color-wheel-toggle${wheelOpen ? " is-active" : ""}`}
      aria-expanded={wheelOpen}
      aria-haspopup="dialog"
      aria-label="原色选择"
      title={wheelOpen
        ? "收起原色选择"
        : "原色选择：按方块本色选出染色后的样子，自动反解染料"}
      onClick={() => setWheelOpen((open) => !open)}
    ><Palette size={14} aria-hidden="true" /></button>
    {wheelOpen ? <DyeColorPicker
      anchor={toggleRef.current}
      hex={target}
      label="原色选择"
      resultColor={solved ? hexOfBytes(solved.rendered) : undefined}
      onPreview={showPreview}
      onCommit={(value) => {
        setPreview(null);
        onChange(dyeFor(surface, value));
      }}
      onCancel={revert}
      onClose={closeWheel}
    >
      {surface === null
        ? <span className="color-wheel-note">未指定单一方块：所选颜色直接作为染料。</span>
        : solved?.clipped
          ? <span className="color-wheel-note is-warning">该方块染不到这个颜色，已取最接近的。</span>
          : <span className="color-wheel-note">选的是染色后的样子，染料按方块本色反解。</span>}
    </DyeColorPicker> : null}
    <div role="group" aria-label="线性 RGB" className="linear-rgb">
      {["R", "G", "B"].map((channel, axis) => {
        const valid = drafts[axis].trim() !== "" && isFiniteFloat32(Number(drafts[axis]));
        return <label key={channel} className="linear-rgb-channel">
          <span>线性 {channel}</span>
          <input className="setting-number" type="text" inputMode="decimal"
            aria-label={`线性 ${channel}`} aria-invalid={!valid}
            title={valid ? `线性 ${channel}：${drafts[axis]}` : "请输入有限的 float32 数值"}
            value={drafts[axis]} onChange={(event) => {
              const next = [...drafts];
              next[axis] = event.target.value;
              setDrafts(next);
            }} onBlur={() => commit(axis)} onKeyDown={(event) => {
              if (event.key === "Enter") { event.preventDefault(); commit(axis); }
              if (event.key === "Escape") setDrafts(color.map(String));
            }} />
        </label>;
      })}
    </div>
  </>;
}
