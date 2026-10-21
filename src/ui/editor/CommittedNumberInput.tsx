// 中文：数字输入框：输入时保留原文，失焦或回车才校验并提交。
import { useEffect, useState } from "react";

interface CommittedNumberInputProps {
  id?: string;
  className?: string;
  label?: string;
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  invalid?: boolean;
  onCommit(value: number): void;
}

/** Keep a user's in-progress digits intact, then validate on blur or Enter. */
export function CommittedNumberInput(props: CommittedNumberInputProps) {
  const [text, setText] = useState(() => String(props.value));
  const parsed = Number(text);
  const valid = text.trim().length > 0 && Number.isFinite(parsed);

  useEffect(() => { setText(String(props.value)); }, [props.value]);

  const commit = (): void => {
    if (valid) props.onCommit(parsed);
    else setText(String(props.value));
  };

  return <input
    id={props.id}
    className={props.className}
    type="number"
    aria-label={props.label}
    aria-invalid={props.invalid || !valid || undefined}
    min={props.min}
    max={props.max}
    step={props.step}
    value={text}
    disabled={props.disabled}
    onChange={(event) => setText(event.currentTarget.value)}
    onBlur={commit}
    onKeyDown={(event) => {
      if (event.key !== "Enter") return;
      // 中文：回车只做失焦，提交统一走 onBlur，避免重复提交。
      event.preventDefault();
      event.currentTarget.blur();
    }}
  />;
}
