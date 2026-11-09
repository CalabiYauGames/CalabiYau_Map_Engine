// 中文：右键面板中的笔刷设置：形状、维度、大小、间距与写入策略。
import { useId } from "react";
import {
  MAX_BRUSH_SIZE,
  MAX_BRUSH_SPACING,
  transitionBrushSettings,
  type BrushDimension,
  type BrushSettings,
  type BrushShape,
  type BrushSpacingMode,
  type BrushTool,
  type PlaceBrushPolicy,
} from "../../editor/brush";
import { IntegerRangeInput } from "./IntegerRangeInput";

interface BrushSettingsSectionProps {
  tool: BrushTool;
  settings: BrushSettings;
  placePolicy: PlaceBrushPolicy;
  maxSize?: number;
  maxSpacing?: number;
  constrained?: boolean;
  onSettings(patch: Partial<BrushSettings>): void;
  onPlacePolicy(policy: PlaceBrushPolicy): void;
}

const SHAPES: readonly { id: BrushShape; label: string }[] = [
  { id: "point", label: "单点" },
  { id: "square", label: "方形" },
  { id: "circle", label: "圆形" },
];

const STROKES: readonly { continuous: boolean; label: string }[] = [
  { continuous: true, label: "连续" },
  { continuous: false, label: "单次" },
];

const DIMENSIONS: readonly { id: BrushDimension; label: string }[] = [
  { id: "plane", label: "平面" },
  { id: "volume", label: "立体" },
];

const SPACING_MODES: readonly { id: BrushSpacingMode; label: string }[] = [
  { id: "edge", label: "外沿" },
  { id: "center", label: "中心" },
];

const PLACE_POLICIES: readonly { id: PlaceBrushPolicy; label: string }[] = [
  { id: "replace", label: "覆盖" },
  { id: "gaps", label: "仅空格" },
];

/** Settings shared by the place, paint and erase brushes in the context panel. */
export function BrushSettingsSection(props: BrushSettingsSectionProps) {
  const id = useId();
  const constrained = props.constrained === true;
  const shape = constrained ? "point" : props.settings.shape;
  const dimension = constrained ? "plane" : props.settings.dimension;
  const size = constrained ? 1 : props.settings.size;
  const spacingMode = constrained ? "edge" : props.settings.spacingMode;
  const spacing = constrained ? 1 : props.settings.spacing;
  const continuous = constrained ? false : props.settings.continuous;
  const maxSize = props.maxSize ?? MAX_BRUSH_SIZE;
  const maxSpacing = props.maxSpacing ?? MAX_BRUSH_SPACING;
  const sizeDisabled = constrained || shape === "point";
  // 中文：套件物品只能单点放置，这里把其余选项统一锁定。
  const dimensionDisabled = constrained || shape === "point";
  const spacingDisabled = constrained || !continuous;
  const shapeLabelId = `${id}-shape-label`;
  const sizeId = `${id}-size`;
  const dimensionLabelId = `${id}-dimension-label`;
  const spacingModeLabelId = `${id}-spacing-mode-label`;
  const spacingId = `${id}-spacing`;
  const strokeLabelId = `${id}-stroke-label`;
  const policyLabelId = `${id}-policy-label`;
  const submitSettings = (patch: Partial<BrushSettings>) => {
    const next = transitionBrushSettings(props.settings, patch, maxSpacing);
    const adjusted = { ...patch };
    if (
      !Object.prototype.hasOwnProperty.call(patch, "spacing")
      && next.spacing !== props.settings.spacing
    ) adjusted.spacing = next.spacing;
    props.onSettings(adjusted);
  };

  return <section className="workspace-section editor-brush-settings" aria-labelledby={`${id}-heading`}>
    <h3 id={`${id}-heading`}>笔刷</h3>
    <div className="editor-fields">
      <div className="editor-field">
        <label id={shapeLabelId}>形状</label>
        <div className="editor-field-control" role="group" aria-labelledby={shapeLabelId}>
          {SHAPES.map((option) => <button
            key={option.id}
            type="button"
            className={`editor-quarter${shape === option.id ? " is-active" : ""}`}
            disabled={constrained}
            aria-pressed={shape === option.id}
            onClick={() => {
              if (!constrained) submitSettings({ shape: option.id });
            }}
          >{option.label}</button>)}
        </div>
      </div>

      <div className="editor-field">
        <label id={dimensionLabelId}>维度</label>
        <div className="editor-field-control" role="group" aria-labelledby={dimensionLabelId}>
          {DIMENSIONS.map((option) => <button
            key={option.id}
            type="button"
            className={`editor-quarter${dimension === option.id ? " is-active" : ""}`}
            disabled={dimensionDisabled}
            aria-pressed={dimension === option.id}
            onClick={() => {
              if (!dimensionDisabled) submitSettings({ dimension: option.id });
            }}
          >{option.label}</button>)}
        </div>
      </div>

      <div className="editor-field">
        <label htmlFor={sizeId}>大小</label>
        <div className="editor-field-control">
          <IntegerRangeInput
            id={sizeId}
            ariaLabel="笔刷大小"
            min={1}
            max={maxSize}
            step={2}
            value={size}
            disabled={sizeDisabled}
            onChange={(value) => {
              if (!sizeDisabled) submitSettings({ size: value });
            }}
          />
        </div>
      </div>

      <div className="editor-field">
        <label id={spacingModeLabelId}>间距基准</label>
        <div className="editor-field-control" role="group" aria-labelledby={spacingModeLabelId}>
          {SPACING_MODES.map((option) => <button
            key={option.id}
            type="button"
            className={`editor-quarter${spacingMode === option.id ? " is-active" : ""}`}
            disabled={spacingDisabled}
            aria-pressed={spacingMode === option.id}
            onClick={() => {
              if (!spacingDisabled) submitSettings({ spacingMode: option.id });
            }}
          >{option.label}</button>)}
        </div>
      </div>

      <div className="editor-field">
        <label htmlFor={spacingId}>间距</label>
        <div className="editor-field-control">
          <IntegerRangeInput
            id={spacingId}
            ariaLabel="笔刷间距"
            min={1}
            max={maxSpacing}
            step={1}
            value={spacing}
            disabled={spacingDisabled}
            onChange={(value) => {
              if (!spacingDisabled) submitSettings({ spacing: value });
            }}
          />
        </div>
      </div>

      <div className="editor-field">
        <label id={strokeLabelId}>笔触</label>
        <div className="editor-field-control" role="group" aria-labelledby={strokeLabelId}>
          {STROKES.map((option) => <button
            key={String(option.continuous)}
            type="button"
            className={`editor-quarter${continuous === option.continuous ? " is-active" : ""}`}
            disabled={constrained}
            aria-pressed={continuous === option.continuous}
            onClick={() => {
              if (!constrained) submitSettings({ continuous: option.continuous });
            }}
          >{option.label}</button>)}
        </div>
      </div>

      {props.tool === "place" ? <div className="editor-field">
        <label id={policyLabelId}>写入</label>
        <div className="editor-field-control" role="group" aria-labelledby={policyLabelId}>
          {PLACE_POLICIES.map((option) => <button
            key={option.id}
            type="button"
            className={`editor-quarter${props.placePolicy === option.id ? " is-active" : ""}`}
            aria-pressed={props.placePolicy === option.id}
            onClick={() => props.onPlacePolicy(option.id)}
          >{option.label}</button>)}
        </div>
      </div> : null}
    </div>
    {constrained ? <p className="editor-note">套件物品仅支持单点放置</p> : null}
  </section>;
}
