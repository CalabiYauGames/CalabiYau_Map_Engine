// 中文：区域选框面板：数字精确定义起点/尺寸，并提供填充、删除、涂装等操作。
import { Eraser, MousePointer2, PaintBucket, PackagePlus, Shield, X } from "lucide-react";
import type { MapGrid } from "../../data/mapGrid";
import { boxSize, boxVolume, type CellBox } from "../../editor/cells";
import { moveBox, withFace, type RegionAction, type RegionFace } from "../../editor/region";
import { NumberRow } from "./NumberRow";
import { useInputInterfaceMode } from "../inputInterface";

const AXIS_LABELS = ["X", "Y", "Z"] as const;
const FACE_LABELS = ["X", "Y", "Z"] as const;

interface RegionSectionProps {
  enabled: boolean;
  /** The box as it stands, or as a drag has it this frame. */
  box: CellBox | null;
  /** Which face the wheel and Page Up are driving. */
  face: RegionFace | null;
  grid: MapGrid;
  onBox(box: CellBox | null, face?: RegionFace | null): void;
  onApply(action: RegionAction): void;
  onAirWall?(): void;
  airWallDisabled?: boolean;
}

/**
 * The region box, as numbers and as verbs.
 *
 * The viewport is where a box is *drawn* -- dragged out, then pushed into shape
 * by its handles -- and this is where it is stated exactly. Both are wanted:
 * pointing is how a builder finds the right place, and typing is the only way
 * to get a room that is exactly sixteen by sixteen by eight.
 *
 * The four verbs are all offered at once rather than deferring to whichever
 * tool is armed, because having drawn a box "fill it" and "select what is in
 * it" are equally likely next thoughts, and charging a trip to the tool row for
 * one of them would be a strange toll. Enter does the same thing with the armed
 * tool, for a hand that is already on the keyboard.
 */
export function RegionSection(props: RegionSectionProps) {
  const inputMode = useInputInterfaceMode();
  const { box, grid } = props;
  if (!box) {
    return <p className="editor-note">
      {inputMode === "touch"
        ? "尚未创建区域选框。可单指轻触场景中的物件进行选择，或使用当前编辑工具直接操作。"
        : "中键拖动，或依次中键单击两个角点创建选区。框选或拖动期间可用移动快捷键逐格微调；选区会留在场景里，可拖动面手柄、滚动滚轮或用升降快捷键调整第三轴，最后按应用快捷键生效。"}
    </p>;
  }

  const size = boxSize(box);
  const cells = boxVolume(box);
  // A start typed into the field slides the whole box, keeping its size: the
  // other reading -- pinning the far side and stretching -- is what the 尺寸
  // row is for, and one field cannot honestly mean both.
  // 中文：输入起点会整体平移选框并保持尺寸。
  const setStart = (axis: number, value: number): void => {
    const delta: [number, number, number] = [0, 0, 0];
    delta[axis] = Math.round(value) - box.min[axis];
    props.onBox(moveBox(box, delta, grid));
  };
  // A size grows from the start, which is the corner the number row above is
  // already about.
  // 中文：尺寸从起点开始增长，与上方起点行对应。
  const setSize = (axis: number, value: number): void => {
    const wanted = Math.max(1, Math.round(value));
    const next = withFace(box, { axis: axis as 0 | 1 | 2, side: 1 }, box.min[axis] + wanted - 1, grid);
    props.onBox(next.box, next.face);
  };

  return <>
    <div className="editor-fields">
      <NumberRow
        label="起点"
        labels={AXIS_LABELS}
        values={box.min}
        disabled={!props.enabled}
        onChange={setStart}
      />
      <NumberRow
        label="尺寸"
        labels={AXIS_LABELS}
        values={size}
        disabled={!props.enabled}
        highlight={props.face?.axis ?? null}
        onChange={setSize}
      />
    </div>
    <p className="editor-note">
      {size.join(" × ")} · {cells.toLocaleString()} 格
      {props.face ? ` · 活动面 ${FACE_LABELS[props.face.axis]}${props.face.side === 1 ? "+" : "−"}` : ""}
    </p>
    <div className="editor-actions">
      <button
        type="button"
        className="secondary-command"
        disabled={!props.enabled}
        title={inputMode === "touch" ? "用当前物件填满这个区域" : "用当前物件填满这个区域（Enter，放置工具下）"}
        onClick={() => props.onApply("fill")}
      ><PackagePlus size={14} />填充</button>
      <button
        type="button"
        className="secondary-command"
        disabled={!props.enabled || props.airWallDisabled || !props.onAirWall}
        title="以 Item 63 玻璃块生成不可见碰撞墙"
        onClick={props.onAirWall}
      ><Shield size={14} />空气墙</button>
      <button
        type="button"
        className="secondary-command is-danger"
        disabled={!props.enabled}
        title={inputMode === "touch" ? "删除区域里的所有方块" : "删除区域里的所有方块（Delete / Backspace）"}
        onClick={() => props.onApply("erase")}
      ><Eraser size={14} />删除</button>
    </div>
    <div className="editor-actions">
      <button
        type="button"
        className="secondary-command"
        disabled={!props.enabled}
        title="把区域里的方块涂成当前颜色"
        onClick={() => props.onApply("paint")}
      ><PaintBucket size={14} />涂装</button>
      <button
        type="button"
        className="secondary-command"
        disabled={!props.enabled}
        title="选中区域里的所有方块"
        onClick={() => props.onApply("select")}
      ><MousePointer2 size={14} />选中</button>
      <button
        type="button"
        className="secondary-command"
        disabled={!props.enabled}
        title={inputMode === "touch" ? "清除这个区域框" : "清除这个区域框（Esc）"}
        onClick={() => props.onBox(null)}
      ><X size={14} />清除</button>
    </div>
  </>;
}
