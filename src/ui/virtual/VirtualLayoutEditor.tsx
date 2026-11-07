// 中文：按键布局编辑器——全屏吞掉触摸，拖动摆位、单键尺寸/透明度/显隐，以及顶栏的全局设置。
import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowDownUp, Check, Eye, EyeOff, Minus, Plus, RotateCcw, FlipHorizontal, GripHorizontal, Minimize2, SlidersHorizontal } from "lucide-react";
import { VIRTUAL_CONTROLS } from "./virtualControlCatalog";
import {
  VIRTUAL_GLOBAL_OPACITY_RANGE,
  VIRTUAL_GLOBAL_SCALE_RANGE,
  VIRTUAL_OPACITY_RANGE,
  VIRTUAL_SCALE_RANGE,
  type PlacedRect,
  type StageSize,
  type VirtualControlDefinition,
  type VirtualControlPlacement,
  type VirtualLayoutOrientation,
} from "./virtualControlTypes";
import type { VirtualControlId } from "./virtualControlTypes";
import { effectivePlacement, useVirtualControlsStore } from "../../state/virtualControlsStore";
import { useVirtualInputStore } from "../../state/virtualInputStore";
import { controlSize, placedRect, placementFromRect, snapToGrid, virtualLayoutScale } from "./virtualControlLayout";
import { VirtualClickButton, VirtualPressButton } from "./VirtualButtons";
import { classNames, controlIcon, usePress } from "./virtualControlPress";
import { panelStyle } from "./VirtualMoreSheet";

const STEP = 0.1;
const INSPECTOR_WIDTH = 188;
const BAR_MARGIN = 8;
const BUBBLE_SIZE = 44;
type ToolbarPoint = { left: number; top: number };

function clampToolbarPoint(point: ToolbarPoint, size: StageSize, stage: StageSize): ToolbarPoint {
  return {
    left: Math.max(BAR_MARGIN, Math.min(point.left, stage.width - size.width - BAR_MARGIN)),
    top: Math.max(BAR_MARGIN, Math.min(point.top, stage.height - size.height - BAR_MARGIN)),
  };
}
/** Round controls read as round ghosts, so a thumb recognises the stick and the latches. */
const ROUND_KINDS = new Set(["stick", "pad", "hold", "toggle", "more", "tools"]);

export interface VirtualLayoutEditorProps {
  stage: StageSize;
  orientation: VirtualLayoutOrientation;
}

function stepped(value: number, delta: number, range: { min: number; max: number }): number {
  const next = Math.round((value + delta) * 100) / 100;
  return Math.min(range.max, Math.max(range.min, next));
}

/**
 * The layout editor replaces the live controls while it is open.
 *
 * Nothing here drives the camera or runs a command: every ghost is inert, and
 * the backdrop swallows each touch so a drag can never reach the canvas and
 * place a block behind the editor.
 */
export function VirtualLayoutEditor({ stage, orientation }: VirtualLayoutEditorProps) {
  const layouts = useVirtualControlsStore((state) => state.layouts);
  const globalScale = useVirtualControlsStore((state) => state.globalScale);
  const globalOpacity = useVirtualControlsStore((state) => state.globalOpacity);
  const setPlacement = useVirtualControlsStore((state) => state.setPlacement);
  const resetPlacement = useVirtualControlsStore((state) => state.resetPlacement);
  const resetLayout = useVirtualControlsStore((state) => state.resetLayout);
  const mirrorLayout = useVirtualControlsStore((state) => state.mirrorLayout);
  const setGlobalScale = useVirtualControlsStore((state) => state.setGlobalScale);
  const setGlobalOpacity = useVirtualControlsStore((state) => state.setGlobalOpacity);
  const setLayoutEditing = useVirtualInputStore((state) => state.setLayoutEditing);
  const [selected, setSelected] = useState<VirtualControlId | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [barHeight, setBarHeight] = useState(0);
  const [barAtBottom, setBarAtBottom] = useState(false);
  const [barPosition, setBarPosition] = useState<ToolbarPoint | null>(null);
  const [bubble, setBubble] = useState<{ side: "left" | "right"; top: number } | null>(null);
  const [dragPosition, setDragPosition] = useState<ToolbarPoint | null>(null);
  const toolbarDragRef = useRef<{
    x: number;
    y: number;
    position: ToolbarPoint;
    draft: ToolbarPoint | null;
  } | null>(null);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const measure = () => {
      const height = bar.getBoundingClientRect().height;
      if (height > 0) setBarHeight(height + 16);
    };
    measure();
    if (typeof ResizeObserver !== "function") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, [stage.width, bubble !== null]);

  const toolbarSize = bubble
    ? { width: BUBBLE_SIZE, height: BUBBLE_SIZE }
    : { width: barRef.current?.getBoundingClientRect().width || Math.min(700, stage.width - 16), height: Math.max(0, barHeight - 16) };
  const toolbarPosition = clampToolbarPoint(dragPosition ?? (bubble
    ? { left: bubble.side === "left" ? BAR_MARGIN : stage.width - BUBBLE_SIZE - BAR_MARGIN, top: bubble.top }
    : barPosition ?? { left: BAR_MARGIN, top: barAtBottom ? stage.height - toolbarSize.height - BAR_MARGIN : BAR_MARGIN }), toolbarSize, stage);
  const toolbarDrag = usePress({
    onPress: (event) => {
      toolbarDragRef.current = { x: event.clientX, y: event.clientY, position: toolbarPosition, draft: null };
    },
    onDrag: (event) => {
      const origin = toolbarDragRef.current;
      if (!origin) return;
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      if (!origin.draft && Math.hypot(dx, dy) < 4) return;
      origin.draft = clampToolbarPoint({ left: origin.position.left + dx, top: origin.position.top + dy }, toolbarSize, stage);
      setDragPosition(origin.draft);
    },
    onRelease: (cancelled) => {
      const origin = toolbarDragRef.current;
      toolbarDragRef.current = null;
      setDragPosition(null);
      if (!origin || cancelled) return;
      if (bubble) {
        setBubble(origin.draft ? {
          side: origin.draft.left + BUBBLE_SIZE / 2 < stage.width / 2 ? "left" : "right",
          top: origin.draft.top,
        } : null);
      } else if (origin.draft) {
        setBarPosition(origin.draft);
      }
    },
  });

  const layoutScale = virtualLayoutScale(stage);
  const ghosts = VIRTUAL_CONTROLS.map((definition) => {
    const placement = effectivePlacement(layouts, orientation, definition.id);
    const size = controlSize(definition.id, placement.scale, globalScale, layoutScale);
    return { definition, placement, rect: placedRect(placement, size, stage, layoutScale) };
  });
  const active = selected === null ? null : ghosts.find((ghost) => ghost.definition.id === selected) ?? null;
  const reservedHeight = bubble || barPosition || dragPosition ? 0 : barHeight;
  const editorArea = { width: stage.width, height: Math.max(0, stage.height - reservedHeight) };
  const inspectorRect = active ? {
    ...active.rect,
    top: Math.max(8, Math.min(active.rect.top, editorArea.height - active.rect.height - 8)),
  } : null;

  const swallow = (event: ReactPointerEvent<HTMLElement>): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  return <>
    <div
      className="virtual-layout-backdrop"
      data-virtual-control="layout"
      onPointerDown={(event) => {
        swallow(event);
        setSelected(null);
      }}
      onPointerMove={swallow}
      onPointerUp={swallow}
      onPointerCancel={swallow}
    />
    <div
      ref={barRef}
      className="virtual-layout-bar"
      data-virtual-control="layout"
      hidden={bubble !== null}
      style={{ left: toolbarPosition.left, top: toolbarPosition.top }}
    >
      <button
        type="button"
        className="virtual-layout-button virtual-layout-drag-handle"
        aria-label="拖动布局工具栏"
        title="拖动布局工具栏"
        data-virtual-control="layout"
        {...toolbarDrag.handlers}
      ><GripHorizontal size={16} /><span className="virtual-layout-bar-label">
          {orientation === "landscape" ? "横屏布局" : "竖屏布局"}
        </span></button>
      <div className="virtual-layout-bar-tools">
        <select
          className="virtual-layout-select"
          aria-label="选择要调整的按键"
          value={selected ?? ""}
          onChange={(event) => setSelected(event.target.value ? event.target.value as VirtualControlId : null)}
        >
          <option value="">选择按键</option>
          {ghosts.map(({ definition, placement }) => <option key={definition.id} value={definition.id}>
            {definition.label}{placement.hidden ? "（已隐藏）" : ""}
          </option>)}
        </select>
        <span className="virtual-layout-bar-group">
          <span>全局尺寸</span>
          <VirtualClickButton
            controlId="layout"
            className="virtual-layout-button"
            ariaLabel="减小全局尺寸"
            run={() => setGlobalScale(stepped(globalScale, -STEP, VIRTUAL_GLOBAL_SCALE_RANGE))}
          ><Minus size={14} /></VirtualClickButton>
          <VirtualClickButton
            controlId="layout"
            className="virtual-layout-button"
            ariaLabel="增大全局尺寸"
            run={() => setGlobalScale(stepped(globalScale, STEP, VIRTUAL_GLOBAL_SCALE_RANGE))}
          ><Plus size={14} /></VirtualClickButton>
        </span>
        <span className="virtual-layout-bar-group">
          <span>全局透明度</span>
          <VirtualClickButton
            controlId="layout"
            className="virtual-layout-button"
            ariaLabel="降低全局透明度"
            run={() => setGlobalOpacity(stepped(globalOpacity, -STEP, VIRTUAL_GLOBAL_OPACITY_RANGE))}
          ><Minus size={14} /></VirtualClickButton>
          <VirtualClickButton
            controlId="layout"
            className="virtual-layout-button"
            ariaLabel="提高全局透明度"
            run={() => setGlobalOpacity(stepped(globalOpacity, STEP, VIRTUAL_GLOBAL_OPACITY_RANGE))}
          ><Plus size={14} /></VirtualClickButton>
        </span>
        <VirtualClickButton
          controlId="layout"
          className="virtual-layout-button"
          ariaLabel="左右镜像当前布局"
          run={() => mirrorLayout(orientation)}
        ><FlipHorizontal size={14} />左右镜像</VirtualClickButton>
        <VirtualClickButton
          controlId="layout"
          className="virtual-layout-button"
          ariaLabel="重置当前方向的按键布局"
          run={() => {
            resetLayout(orientation);
            setSelected(null);
          }}
        ><RotateCcw size={14} />重置布局</VirtualClickButton>
        <VirtualClickButton
          controlId="layout"
          className="virtual-layout-button"
          ariaLabel={barAtBottom ? "把工具栏移到顶部" : "把工具栏移到底部"}
          run={() => {
            setBarPosition(null);
            setBarAtBottom((current) => !current);
          }}
        ><ArrowDownUp size={14} />{barAtBottom ? "移到顶部" : "移到底部"}</VirtualClickButton>
      </div>
      <VirtualPressButton
        controlId="layout"
        className="virtual-layout-button"
        ariaLabel="收起布局工具栏至侧边"
        run={() => {
          setSelected(null);
          setBubble({ side: toolbarPosition.left + toolbarSize.width / 2 <= stage.width / 2 ? "left" : "right", top: toolbarPosition.top });
        }}
      ><Minimize2 size={14} /></VirtualPressButton>
      <VirtualPressButton
        controlId="layout"
        className="virtual-layout-button virtual-layout-button--primary"
        ariaLabel="完成按键布局编辑"
        run={() => setLayoutEditing(false)}
      ><Check size={14} />完成</VirtualPressButton>
    </div>
    {bubble ? <button
      type="button"
      className="virtual-layout-bubble"
      style={{ left: toolbarPosition.left, top: toolbarPosition.top }}
      data-virtual-control="layout"
      aria-label="展开布局工具栏"
      title="点击展开，拖动可移至另一侧"
      {...toolbarDrag.handlers}
      onClick={(event) => { if (event.detail === 0) setBubble(null); }}
    ><SlidersHorizontal size={18} /><span>布局</span></button> : null}
    <div className="virtual-layout-surface" data-virtual-control="layout" style={{ top: barAtBottom ? 0 : reservedHeight, bottom: barAtBottom ? reservedHeight : 0 }}>
      <div className="virtual-layout-canvas" style={{ width: stage.width, height: stage.height }} onPointerDown={(event) => {
        if (event.target === event.currentTarget) setSelected(null);
      }}>
        {ghosts.filter(({ definition, placement }) => !placement.hidden || definition.id === selected).map(({ definition, placement, rect }) => <LayoutGhost
          key={definition.id}
          definition={definition}
          placement={placement}
          rect={rect}
          stage={stage}
          layoutScale={layoutScale}
          selected={definition.id === selected}
          onSelect={() => setSelected(definition.id)}
          onCommit={(next) => setPlacement(orientation, definition.id, next)}
        />)}
      </div>
    </div>
    {active && inspectorRect ? <div
      className="virtual-layout-inspector-layer"
      style={{ top: barAtBottom ? 0 : reservedHeight, bottom: barAtBottom ? reservedHeight : 0 }}
    ><div
          className="virtual-layout-inspector"
          style={panelStyle(inspectorRect, editorArea, INSPECTOR_WIDTH)}
          data-virtual-control="layout"
          role="group"
          aria-label={`${active.definition.label} 按键设置`}
        >
          <span className="virtual-layout-inspector-title">{active.definition.label}</span>
          <div className="virtual-layout-inspector-row">
            <span>尺寸</span>
            <span className="virtual-layout-inspector-value">{active.placement.scale.toFixed(1)}</span>
            <VirtualClickButton
              controlId="layout"
              className="virtual-layout-button"
              ariaLabel="减小此按键尺寸"
              run={() => setPlacement(orientation, active.definition.id, {
                ...active.placement,
                scale: stepped(active.placement.scale, -STEP, VIRTUAL_SCALE_RANGE),
              })}
            ><Minus size={14} /></VirtualClickButton>
            <VirtualClickButton
              controlId="layout"
              className="virtual-layout-button"
              ariaLabel="增大此按键尺寸"
              run={() => setPlacement(orientation, active.definition.id, {
                ...active.placement,
                scale: stepped(active.placement.scale, STEP, VIRTUAL_SCALE_RANGE),
              })}
            ><Plus size={14} /></VirtualClickButton>
          </div>
          <div className="virtual-layout-inspector-row">
            <span>透明度</span>
            <span className="virtual-layout-inspector-value">{active.placement.opacity.toFixed(1)}</span>
            <VirtualClickButton
              controlId="layout"
              className="virtual-layout-button"
              ariaLabel="降低此按键透明度"
              run={() => setPlacement(orientation, active.definition.id, {
                ...active.placement,
                opacity: stepped(active.placement.opacity, -STEP, VIRTUAL_OPACITY_RANGE),
              })}
            ><Minus size={14} /></VirtualClickButton>
            <VirtualClickButton
              controlId="layout"
              className="virtual-layout-button"
              ariaLabel="提高此按键透明度"
              run={() => setPlacement(orientation, active.definition.id, {
                ...active.placement,
                opacity: stepped(active.placement.opacity, STEP, VIRTUAL_OPACITY_RANGE),
              })}
            ><Plus size={14} /></VirtualClickButton>
          </div>
          <div className="virtual-layout-inspector-row">
            <VirtualClickButton
              controlId="layout"
              className="virtual-layout-button"
              ariaLabel={active.placement.hidden ? "显示此按键" : "隐藏此按键"}
              run={() => setPlacement(orientation, active.definition.id, {
                ...active.placement,
                hidden: !active.placement.hidden,
              })}
            >{active.placement.hidden
              ? <><Eye size={14} />显示</>
              : <><EyeOff size={14} />隐藏</>}</VirtualClickButton>
            <VirtualClickButton
              controlId="layout"
              className="virtual-layout-button"
              ariaLabel="重置此按键"
              run={() => resetPlacement(orientation, active.definition.id)}
            ><RotateCcw size={14} />重置此按键</VirtualClickButton>
          </div>
    </div></div> : null}
  </>;
}

interface LayoutGhostProps {
  definition: VirtualControlDefinition;
  placement: VirtualControlPlacement;
  rect: PlacedRect;
  stage: StageSize;
  layoutScale: number;
  selected: boolean;
  onSelect(): void;
  onCommit(placement: VirtualControlPlacement): void;
}

/**
 * One draggable stand-in for a control.
 *
 * The drag runs through the element's own style so a move costs no React
 * render, then commits once on release; the committed rect goes back through
 * `placementFromRect`, which is the only thing that decides an anchor.
 */
function LayoutGhost({ definition, placement, rect, stage, layoutScale, selected, onSelect, onCommit }: LayoutGhostProps) {
  const elementRef = useRef<HTMLButtonElement | null>(null);
  const originRef = useRef<{ x: number; y: number; rect: PlacedRect } | null>(null);
  const draftRef = useRef<VirtualControlPlacement | null>(null);

  const { pressed, handlers } = usePress({
    onPress: (event) => {
      originRef.current = { x: event.clientX, y: event.clientY, rect };
      draftRef.current = null;
      onSelect();
    },
    onDrag: (event) => {
      const origin = originRef.current;
      if (!origin) return;
      const left = snapToGrid(origin.rect.left + (event.clientX - origin.x));
      const top = snapToGrid(origin.rect.top + (event.clientY - origin.y));
      const size = { width: origin.rect.width, height: origin.rect.height };
      const draft = placementFromRect({ left, top, ...size }, stage, {
        scale: placement.scale,
        opacity: placement.opacity,
        hidden: placement.hidden,
      }, layoutScale);
      const live = placedRect(draft, size, stage, layoutScale);
      draftRef.current = draft;
      const node = elementRef.current;
      if (node) {
        node.style.left = `${live.left}px`;
        node.style.top = `${live.top}px`;
      }
    },
    onRelease: (cancelled) => {
      originRef.current = null;
      const draft = draftRef.current;
      draftRef.current = null;
      if (!draft) return;
      if (!cancelled) {
        onCommit(draft);
        return;
      }
      // A drag the browser took away (a pan, a system gesture) was never put
      // down, so nothing is saved: the ghost goes back to where it was.
      const node = elementRef.current;
      if (node) {
        node.style.left = `${rect.left}px`;
        node.style.top = `${rect.top}px`;
      }
    },
  });

  const icon = controlIcon(definition.id);
  return <button
    type="button"
    ref={elementRef}
    className={classNames(
      "virtual-layout-ghost",
      ROUND_KINDS.has(definition.kind) && "virtual-layout-ghost--round",
      placement.hidden && "is-hidden",
      selected && "is-selected",
      pressed && "is-pressed",
    )}
    style={{
      left: `${rect.left}px`,
      top: `${rect.top}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
    }}
    aria-label={`${definition.label} 按键位置`}
    aria-pressed={selected}
    data-virtual-control={definition.id}
    data-layout-ghost={definition.id}
    {...handlers}
  >
    {icon ? <span className="virtual-control-icon" aria-hidden="true">{icon}</span> : null}
    <span className="virtual-control-label">{definition.label}</span>
    {placement.hidden ? <span className="virtual-layout-ghost-badge">已隐藏</span> : null}
  </button>;
}
