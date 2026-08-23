import { Magnet, Move3D, RotateCw, Scale3D } from "lucide-react";
import type { GizmoSnap, TransformMode } from "../../editor/gizmo";
import type { TransformCapabilities } from "../../editor/actors";
import { TRANSFORM_MODES } from "../../state/editorStore";
import { shortcutLabel, useShortcutStore, type ShortcutCommandId } from "../../state/shortcutStore";
import { useInputInterfaceMode } from "../inputInterface";

interface TransformToggleProps {
  mode: TransformMode;
  snapping: boolean;
  snap: GizmoSnap;
  /** How many blocks the handles are standing on, so it can say when none are. */
  selectionCount: number;
  capabilities: TransformCapabilities;
  onMode(mode: TransformMode): void;
  onSnapping(value: boolean): void;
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
  </div>;
}
