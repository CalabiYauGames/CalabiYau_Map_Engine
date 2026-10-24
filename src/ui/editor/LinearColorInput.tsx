import { useEffect, useState } from "react";
import { isFiniteFloat32, linearRgb, type LinearRgb } from "../../editor/linearColor";
import { hexOf, linearOf } from "./hex";

export function LinearColorInput({
  id,
  color,
  onChange,
}: {
  id: string;
  color: readonly number[];
  onChange(color: LinearRgb): void;
}) {
  const [hex, setHex] = useState(() => hexOf(color));
  const [drafts, setDrafts] = useState(() => color.map(String));
  useEffect(() => {
    setHex(hexOf(color));
    setDrafts(color.map(String));
  }, [color[0], color[1], color[2]]);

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

  return <>
    <input id={id} className="setting-color" type="color" value={hexOf(color)}
      onChange={(event) => onChange(linearOf(event.target.value))} />
    <input className="setting-number editor-hex" type="text" value={hex} spellCheck={false}
      aria-label="颜色十六进制" aria-invalid={!/^#?[0-9a-f]{6}$/i.test(hex.trim())}
      onChange={(event) => setHex(event.target.value)} onBlur={commitHex}
      onKeyDown={(event) => {
        if (event.key === "Enter") { event.preventDefault(); commitHex(); }
        if (event.key === "Escape") setHex(hexOf(color));
      }} />
    <div role="group" aria-label="线性 RGB"
      style={{ order: 1, display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 6, width: "100%" }}>
      {["R", "G", "B"].map((channel, axis) => {
        const valid = drafts[axis].trim() !== "" && isFiniteFloat32(Number(drafts[axis]));
        return <label key={channel} style={{ display: "grid", gap: 3, minWidth: 0 }}>
          <span>线性 {channel}</span>
          <input className="setting-number" type="text" inputMode="decimal"
            style={{ width: "100%", minWidth: 0, boxSizing: "border-box" }}
            aria-label={`线性 ${channel}`} aria-invalid={!valid}
            title={valid ? `线性 ${channel}` : "请输入有限的 float32 数值"}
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
