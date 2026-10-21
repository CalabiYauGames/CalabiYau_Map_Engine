// 中文：视口角落的变换模式开关：移动/旋转/缩放、吸附与单次移动步长。
import { useEffect, useId, useRef, useState } from "react";
import { Magnet, Move3D, RotateCw, Scale3D } from "lucide-react";
import type { GizmoSnap, TransformMode } from "../../editor/gizmo";
import type { TransformCapabilities } from "../../editor/actors";
import {
  MAX_MOVE_STEP,
  MIN_MOVE_STEP,
  effectiveMoveStep,
  moveStepLabel,
  normalizeMoveStep,
} from "../../editor/moveCommands";
import { TRANSFORM_MODES } from "../../state/editorStore";
import { shortcutLabel, useShortcutStore, type ShortcutCommandId } from "../../state/shortcutStore";
import { useInputInterfaceMode } from "../inputInterface";

interface TransformToggleProps {
  mode: TransformMode;
  snapping: boolean;
  snap: GizmoSnap;
  moveStep: number;
  compactSelection: boolean;
  /** How many blocks the handles are standing on, so it can say when none are. */
  selectionCount: number;
  capabilities: TransformCapabilities;
  onMode(mode: TransformMode): void;
  onSnapping(value: boolean): void;
  onMoveStep(value: number): boolean | void;
}

const MODE_ICONS: Record<TransformMode, React.ReactNode> = {
  translate: <Move3D size={15} />,
  rotate: <RotateCw size={15} />,
  scale: <Scale3D size={15} />,
};

/** What the snap step reads as, in the unit its own mode is measured in. */
function snapLabel(mode: TransformMode, snap: GizmoSnap): string {
  if (mode === "rotate") return `${snap.rotate}°`;
  if (mode === "scale") return `×${snap.scale}`;
  // Scene metres are the gizmo's own unit; centimetres are the file's, and the
  // one a builder reads everywhere else in this editor.
  return `${Math.round(snap.translate * 100)} cm`;
}

/** A commit-on-blur field keeps partial digits out of persisted editor state. */
function MoveStepInput(props: Pick<TransformToggleProps, "moveStep" | "compactSelection" | "onMoveStep">) {
  const [text, setText] = useState(() => moveStepLabel(props.moveStep));
  const cancelBlur = useRef(false);
  const compactNoteId = useId();
  const parsed = Number(text);
  const valid = text.trim().length > 0
    && Number.isFinite(parsed)
    && parsed >= MIN_MOVE_STEP
    && parsed <= MAX_MOVE_STEP;

  useEffect(() => { setText(moveStepLabel(props.moveStep)); }, [props.moveStep]);

  const reset = (): void => setText(moveStepLabel(props.moveStep));
  const commit = (): void => {
    if (!valid) {
      reset();
      return;
    }
    const value = normalizeMoveStep(parsed);
    const accepted = props.onMoveStep(value) !== false;
    setText(moveStepLabel(accepted ? value : props.moveStep));
  };

  const configuredStep = normalizeMoveStep(props.moveStep);
  const actualStep = effectiveMoveStep(configuredStep, props.compactSelection);
  const compactNote = actualStep === configuredStep
    ? "占格物品仅支持整格"
    : `当前选区实际 ${actualStep.toFixed(2)} 格`;

  return <label
    className="viewport-move-step"
    title={props.compactSelection
      ? `设置为 ${moveStepLabel(props.moveStep)} 格；${compactNote}`
      : `方向键与 Page Up / Page Down 每次移动 ${moveStepLabel(props.moveStep)} 格`}
  >
    <span>单次移动</span>
    <input
      type="number"
      inputMode="decimal"
      aria-label="单次移动格数"
      aria-describedby={props.compactSelection ? compactNoteId : undefined}
      aria-invalid={!valid || undefined}
      min={MIN_MOVE_STEP}
      max={MAX_MOVE_STEP}
      step="0.01"
      value={text}
      onChange={(event) => setText(event.currentTarget.value)}
      onBlur={() => {
        if (cancelBlur.current) {
          cancelBlur.current = false;
          reset();
          return;
        }
        commit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          // 中文：Escape 放弃输入并还原，Enter 则失焦提交。
          event.preventDefault();
          cancelBlur.current = true;
          reset();
          event.currentTarget.blur();
          return;
        }
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.currentTarget.blur();
      }}
    />
    <span>格</span>
    {props.compactSelection
      ? <span id={compactNoteId} className="viewport-move-step-limit" role="status">{compactNote}</span>
      : null}
  </label>;
}

/**
 * The transformer's mode switch in the viewport corner.
 *
 * Three modes rather than three tools because they do not change what a click
 * *means* -- the transformer is armed either way -- only which set of handles
 * is offered.
 *
 * Over the viewport rather than in a panel because the answer is on the map:
 * the handles change under the cursor as the mode does, which is the whole
 * feedback loop. Only while the transformer is armed -- see `App`.
 */
export function TransformToggle(props: TransformToggleProps) {
  const bindings = useShortcutStore((state) => state.bindings);
  const inputMode = useInputInterfaceMode();
  return <div className="viewport-dock viewport-dock--transform">
    {props.selectionCount === 0
      ? <span className="viewport-dock-note">选中方块后出现变换手柄</span>
      : null}
    <div className="viewport-dock-group" role="group" aria-label="变换模式">
      {TRANSFORM_MODES.map((mode) => <button
        key={mode.id}
        type="button"
        className={`viewport-dock-button${props.mode === mode.id ? " is-active" : ""}`}
        aria-pressed={props.mode === mode.id}
        disabled={mode.id === "rotate"
          ? !props.capabilities.rotateAxes.some(Boolean)
          : mode.id === "scale" && !props.capabilities.scale}
        title={inputMode === "touch"
          ? `${mode.label}：轻触切换，单指拖动手柄操作`
          : `${mode.label}（${shortcutLabel(`transform-${mode.id}` as ShortcutCommandId, bindings)}）：${mode.hint}`}
        onClick={() => props.onMode(mode.id)}
      >
        {MODE_ICONS[mode.id]}
        <span>{mode.label}</span>
        {inputMode === "desktop" ? <kbd>{shortcutLabel(`transform-${mode.id}` as ShortcutCommandId, bindings)}</kbd> : null}
      </button>)}
    </div>
    <button
      type="button"
      className={`viewport-dock-button${props.snapping ? " is-active" : ""}`}
      aria-pressed={props.snapping}
      title={inputMode === "touch"
        ? `吸附：拖动时按 ${snapLabel(props.mode, props.snap)} 取整`
        : `吸附：拖动时按 ${snapLabel(props.mode, props.snap)} 取整。按住 Ctrl 可临时关闭`}
      onClick={() => props.onSnapping(!props.snapping)}
    >
      <Magnet size={15} />
      <span>{snapLabel(props.mode, props.snap)}</span>
    </button>
    <MoveStepInput
      moveStep={props.moveStep}
      compactSelection={props.compactSelection}
      onMoveStep={props.onMoveStep}
    />
  </div>;
}
