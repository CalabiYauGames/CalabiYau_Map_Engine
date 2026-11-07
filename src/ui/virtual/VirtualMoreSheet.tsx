// 中文：更多面板与工具选择浮层——列出全部命令、工具与布局编辑入口，点击外部关闭。
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { LayoutGrid, CircleHelp } from "lucide-react";
import { TOOL_PICKER_COMMANDS, VIRTUAL_CONTROLS } from "./virtualControlCatalog";
import type {
  PlacedRect,
  StageSize,
  VirtualAvailability,
  VirtualControlDefinition,
  VirtualControlId,
  VirtualControlsContext,
  VirtualLatchId,
} from "./virtualControlTypes";
import type { EditTool } from "../../state/editorStore";
import type { ShortcutCommandId } from "../../state/shortcutStore";
import { VirtualClickButton } from "./VirtualButtons";
import { classNames, controlIcon } from "./virtualControlPress";

/** Kinds the 更多 sheet can run; sticks, pads, fly and 速度 only make sense under a finger. */
const SHEET_KINDS = new Set(["tap", "toggle", "tools"]);

const SHEET_WIDTH = 300;
const PANEL_GAP = 8;
const STAGE_MARGIN = 8;

/**
 * Place a panel next to its control without letting it leave the stage.
 *
 * Opens on whichever side of the control has more room -- above a control in
 * the lower half, so it never covers the thumb -- and is capped to that room
 * and scrolls, because on a 300px landscape stage neither side is guaranteed
 * to hold a whole panel of 44px touch rows.
 */
export function panelStyle(rect: PlacedRect, stage: StageSize, width: number): CSSProperties {
  const maxLeft = Math.max(STAGE_MARGIN, stage.width - width - STAGE_MARGIN);
  const left = Math.min(Math.max(rect.left + rect.width / 2 - width / 2, STAGE_MARGIN), maxLeft);
  const spaceAbove = rect.top - PANEL_GAP - STAGE_MARGIN;
  const spaceBelow = stage.height - (rect.top + rect.height) - PANEL_GAP - STAGE_MARGIN;
  const above = spaceAbove >= spaceBelow;
  const room = Math.max(STAGE_MARGIN * 4, above ? spaceAbove : spaceBelow);
  const vertical = above
    ? { bottom: `${Math.max(STAGE_MARGIN, stage.height - rect.top + PANEL_GAP)}px` }
    : { top: `${Math.min(rect.top + rect.height + PANEL_GAP, Math.max(STAGE_MARGIN, stage.height - STAGE_MARGIN))}px` };
  return { left: `${left}px`, width: `${width}px`, maxHeight: `${room}px`, overflowY: "auto", ...vertical };
}

export function moreSheetWidth(stage: StageSize): number {
  return Math.min(SHEET_WIDTH, Math.max(180, stage.width - STAGE_MARGIN * 2));
}

/**
 * Close on the first touch outside the panel.
 *
 * The panel's own opener is excluded: it toggles the panel itself, and would
 * otherwise reopen whatever this handler had just closed.
 */
function useOutsideClose(ownerId: VirtualControlId, onClose: () => void): (node: HTMLElement | null) => void {
  const nodeRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const onPointerDown = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (nodeRef.current?.contains(target)) return;
      if (target.closest(`[data-virtual-control="${ownerId}"]`)) return;
      closeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [ownerId]);

  return (node) => {
    nodeRef.current = node;
  };
}

export interface VirtualToolPickerProps {
  style: CSSProperties;
  tool: EditTool;
  disabled?: boolean;
  onSelect(command: ShortcutCommandId): void;
  onClose(): void;
}

/** The six edit tools, as the keyboard commands that switch them. */
export function VirtualToolPicker({ style, tool, disabled = false, onSelect, onClose }: VirtualToolPickerProps) {
  const attach = useOutsideClose("tool-picker", onClose);
  return <div
    className="virtual-popover"
    style={style}
    role="group"
    aria-label="编辑工具"
    data-virtual-control="tool-picker"
    ref={attach}
  >
    {TOOL_PICKER_COMMANDS.map((entry) => <VirtualClickButton
      key={entry.command}
      controlId="tool-picker"
      className={classNames("virtual-popover-item", entry.tool === tool && "is-active")}
      ariaLabel={`工具：${entry.label}`}
      disabled={disabled}
      run={() => {
        onSelect(entry.command);
        onClose();
      }}
    >{entry.label}</VirtualClickButton>)}
  </div>;
}

export interface VirtualMoreSheetProps {
  style: CSSProperties;
  context: VirtualControlsContext;
  latches: Readonly<Record<VirtualLatchId, boolean>>;
  availabilityOf(id: VirtualControlId): VirtualAvailability;
  onRunDefinition(definition: VirtualControlDefinition, element: HTMLElement | null): void;
  onToggleLatch(latch: VirtualLatchId): void;
  onEditLayout(): void;
  onHelp(): void;
  onClose(): void;
}

/**
 * Every command the overlay can run, in one list.
 *
 * Deliberately NOT `aria-modal`: an aria-modal element makes assistive layers
 * treat the canvas as unreachable, and on iOS it freezes the camera because
 * touches outside stop being delivered.
 */
export function VirtualMoreSheet({
  style,
  context,
  latches,
  availabilityOf,
  onRunDefinition,
  onToggleLatch,
  onEditLayout,
  onHelp,
  onClose,
}: VirtualMoreSheetProps) {
  const attach = useOutsideClose("more", onClose);
  const [toolsOpen, setToolsOpen] = useState(false);

  const rows: ReactNode[] = [];
  for (const definition of VIRTUAL_CONTROLS) {
    if (definition.id === "more" || !SHEET_KINDS.has(definition.kind)) continue;
    const availability = availabilityOf(definition.id);
    if (availability === "hidden") continue;
    const disabled = availability === "disabled";
    const icon = controlIcon(definition.id);
    const content: ReactNode = <>
      {icon ? <span className="virtual-control-icon" aria-hidden="true">{icon}</span> : null}
      <span>{definition.label}</span>
    </>;

    if (definition.kind === "toggle" && definition.latch) {
      const latch = definition.latch;
      rows.push(<VirtualClickButton
        key={definition.id}
        controlId={definition.id}
        className={classNames("virtual-sheet-item", latches[latch] && "is-active")}
        ariaLabel={definition.description}
        disabled={disabled}
        run={() => onToggleLatch(latch)}
      >{content}</VirtualClickButton>);
      continue;
    }

    if (definition.kind === "tools") {
      rows.push(<VirtualClickButton
        key={definition.id}
        controlId={definition.id}
        className={classNames("virtual-sheet-item", toolsOpen && "is-active")}
        ariaLabel={definition.description}
        disabled={disabled}
        run={() => setToolsOpen((open) => !open)}
      >{content}</VirtualClickButton>);
      continue;
    }

    rows.push(<VirtualClickButton
      key={definition.id}
      controlId={definition.id}
      className="virtual-sheet-item"
      ariaLabel={definition.description}
      disabled={disabled}
      run={(_repeat, element) => {
        onRunDefinition(definition, element);
        onClose();
      }}
    >{content}</VirtualClickButton>);
  }

  return <div
    className="virtual-sheet"
    style={style}
    role="group"
    aria-label="全部操作"
    data-virtual-control="more"
    ref={attach}
  >
    <span className="virtual-sheet-title">全部操作</span>
    <div className="virtual-sheet-grid">{rows}</div>
    {toolsOpen ? <div className="virtual-sheet-tools" role="group" aria-label="编辑工具">
      {TOOL_PICKER_COMMANDS.map((entry) => <VirtualClickButton
        key={entry.command}
        controlId="tool-picker"
        className={classNames("virtual-sheet-item", entry.tool === context.tool && "is-active")}
        ariaLabel={`工具：${entry.label}`}
        run={() => {
          onRunDefinition({ ...virtualToolDefinition(entry.command), label: entry.label }, null);
          onClose();
        }}
      >{entry.label}</VirtualClickButton>)}
    </div> : null}
    <span className="virtual-sheet-title">布局与帮助</span>
    <div className="virtual-sheet-grid">
      <VirtualClickButton
        controlId="more"
        className="virtual-sheet-item"
        ariaLabel="自定义按键布局"
        run={() => {
          onEditLayout();
          onClose();
        }}
      >
        <span className="virtual-control-icon" aria-hidden="true"><LayoutGrid size={16} /></span>
        <span>自定义按键布局</span>
      </VirtualClickButton>
      <VirtualClickButton
        controlId="more"
        className="virtual-sheet-item"
        ariaLabel="操作说明"
        run={() => {
          onHelp();
          onClose();
        }}
      >
        <span className="virtual-control-icon" aria-hidden="true"><CircleHelp size={16} /></span>
        <span>操作说明</span>
      </VirtualClickButton>
    </div>
  </div>;
}

/** A tool command dispatched from the sheet reuses the 工具 control's plumbing. */
function virtualToolDefinition(command: ShortcutCommandId): VirtualControlDefinition {
  return {
    id: "tool-picker",
    kind: "tap",
    group: "edit",
    label: "工具",
    description: "切换编辑工具",
    command,
    width: 48,
    height: 48,
  };
}
