// 中文：整数范围输入：滑块用于连续调整，数字框用于精确输入（失焦提交）。
import { useEffect, useRef, useState, type KeyboardEvent } from "react";

interface IntegerRangeInputProps {
  id: string;
  ariaLabel: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  onChange(value: number): void;
}

function normalizedValue(value: number, min: number, max: number, step: number): number {
  const finite = Number.isFinite(value) ? value : min;
  const clamped = Math.min(max, Math.max(min, finite));
  return Math.min(max, min + Math.round((clamped - min) / step) * step);
}

/** A slider for repeated changes and a draft-backed number field for exact input. */
export function IntegerRangeInput(props: IntegerRangeInputProps) {
  const step = props.step ?? 1;
  const focused = useRef(false);
  const [draft, setDraft] = useState(String(props.value));

  useEffect(() => {
    if (!focused.current) setDraft(String(props.value));
  }, [props.value]);

  const commit = () => {
    const next = normalizedValue(Number(draft), props.min, props.max, step);
    setDraft(String(next));
    if (next !== props.value) props.onChange(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") event.currentTarget.blur();
    // 中文：Escape 放弃草稿值并失焦，不会提交。
    if (event.key === "Escape") {
      setDraft(String(props.value));
      event.currentTarget.blur();
    }
  };

  return <>
    <input
      id={props.id}
      type="range"
      min={props.min}
      max={props.max}
      step={step}
      value={props.value}
      disabled={props.disabled}
      aria-label={`${props.ariaLabel}滑杆`}
      onChange={(event) => {
        const next = normalizedValue(Number(event.target.value), props.min, props.max, step);
        setDraft(String(next));
        props.onChange(next);
      }}
    />
    <input
      className="setting-number editor-range-number"
      type="number"
      inputMode="numeric"
      min={props.min}
      max={props.max}
      step={step}
      value={draft}
      disabled={props.disabled}
      aria-label={props.ariaLabel}
      onFocus={(event) => {
        focused.current = true;
        event.currentTarget.select();
      }}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        focused.current = false;
        commit();
      }}
      onKeyDown={onKeyDown}
    />
  </>;
}
