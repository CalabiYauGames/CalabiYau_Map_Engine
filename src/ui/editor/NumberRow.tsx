// 中文：每个轴一个数字输入的行控件，由检查器与区域面板共用。
import type { ChangeEvent } from "react";

interface NumberRowProps {
  label: string;
  values: readonly number[];
  labels: readonly string[];
  step?: number;
  min?: number;
  max?: number;
  disabled?: boolean;
  /** Disable individual axes while leaving the supported ones editable. */
  disabledAxes?: readonly boolean[];
  /** Marks one axis as the one currently being driven elsewhere. */
  highlight?: number | null;
  onChange(index: number, value: number): void;
}

/**
 * A labelled row of numbers, one per axis.
 *
 * Shared by the inspector and the region panel because they are asking the same
 * question -- "where exactly", in the file's own units -- and a form is the
 * right place for it: the viewport is for the operations a builder repeats, and
 * a form is for the ones that need a number nobody can point at, such as a room
 * that has to be exactly sixteen cells deep.
 */
export function NumberRow(props: NumberRowProps) {
  const onChange = (index: number) => (event: ChangeEvent<HTMLInputElement>) => {
    const next = Number(event.target.value);
    if (Number.isFinite(next)) props.onChange(index, next);
  };
  return <div className="editor-vector">
    <span className="editor-vector-label">{props.label}</span>
    <div>
      {props.values.map((value, index) => <label
        key={props.labels[index]}
        className={`editor-vector-axis${props.highlight === index ? " is-armed" : ""}`}
      >
        <span>{props.labels[index]}</span>
        <input
          className="setting-number"
          type="number"
          step={props.step ?? 1}
          min={props.min}
          max={props.max}
          disabled={props.disabled || props.disabledAxes?.[index]}
          value={Number.isInteger(value) ? value : Number(value.toFixed(4))}
          onChange={onChange(index)}
        />
      </label>)}
    </div>
  </div>;
}
