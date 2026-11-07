// 中文：触控虚拟按键总层——测量舞台、摆放全部控件、分发命令，并在布局编辑时接管触摸。
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { VIRTUAL_CONTROLS } from "./virtualControlCatalog";
import type {
  PlacedRect,
  StageSize,
  VirtualCameraHost,
  VirtualControlDefinition,
  VirtualControlId,
  VirtualControlsActions,
  VirtualControlsContext,
  VirtualLatchId,
} from "./virtualControlTypes";
import { effectivePlacement, useVirtualControlsStore } from "../../state/virtualControlsStore";
import { useVirtualInputStore } from "../../state/virtualInputStore";
import { controlSize, dockBandInsets, orientationOf, placedRect, virtualLayoutScale } from "./virtualControlLayout";
import { virtualControlAvailability } from "./virtualControlAvailability";
import {
  VirtualHoldButton,
  VirtualNudgePad,
  VirtualPanelButton,
  VirtualSpeedControl,
  VirtualTapButton,
  VirtualToggleButton,
  controlCentrePoint,
} from "./VirtualButtons";
import { VirtualStick } from "./VirtualStick";
import { VirtualLookPad } from "./VirtualLookPad";
import { VirtualMoreSheet, VirtualToolPicker, moreSheetWidth, panelStyle } from "./VirtualMoreSheet";
import { VirtualLayoutEditor } from "./VirtualLayoutEditor";
import "../../styles/virtualControls.css";

const TOOL_PICKER_WIDTH = 116;

export interface VirtualControlsProps {
  /** The app's `SceneController` ref; null between scenes. */
  host: MutableRefObject<VirtualCameraHost | null>;
  context: VirtualControlsContext;
  actions: VirtualControlsActions;
}

interface PlacedControl {
  definition: VirtualControlDefinition;
  rect: PlacedRect;
  opacity: number;
  hidden: boolean;
  disabled: boolean;
}

/**
 * Measure the stage the overlay covers.
 *
 * `ResizeObserver` is the only thing that notices a panel resize, a keyboard
 * appearing or a rotation without polling; jsdom and older WebViews may not
 * have it, so the window's own resize event stands in there.
 */
function useStageSize(ref: MutableRefObject<HTMLDivElement | null>): StageSize {
  const [size, setSize] = useState<StageSize>(() => ({
    width: typeof window === "undefined" ? 0 : window.innerWidth,
    height: typeof window === "undefined" ? 0 : window.innerHeight,
  }));

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = (): void => {
      const box = node.getBoundingClientRect();
      const width = box.width || window.innerWidth;
      const height = box.height || window.innerHeight;
      setSize((previous) => (previous.width === width && previous.height === height
        ? previous
        : { width, height }));
    };
    measure();
    if (typeof ResizeObserver !== "function") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);

  return size;
}

/**
 * The complete touch control surface.
 *
 * Nothing in here is reachable from a keyboard or a mouse on desktop: the app
 * decides whether to mount it at all, every action runs from a touch pointer
 * (or an assistive click, which carries no pointer), and no code path
 * synthesises a KeyboardEvent.
 */
export function VirtualControls({ host, context, actions }: VirtualControlsProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stage = useStageSize(rootRef);
  const orientation = orientationOf(stage);
  const layoutScale = virtualLayoutScale(stage);

  const layouts = useVirtualControlsStore((state) => state.layouts);
  const globalScale = useVirtualControlsStore((state) => state.globalScale);
  const globalOpacity = useVirtualControlsStore((state) => state.globalOpacity);

  const layoutEditing = useVirtualInputStore((state) => state.layoutEditing);
  const toggleLatch = useVirtualInputStore((state) => state.toggleLatch);
  // Mirrored into the camera by the scene itself, not from here (see
  // `virtualBoostActive`): a replaced controller then reads it on its own.
  const boost = useVirtualInputStore((state) => state.boost);
  const shift = useVirtualInputStore((state) => state.shift);
  const ctrl = useVirtualInputStore((state) => state.ctrl);
  const drill = useVirtualInputStore((state) => state.drill);
  const regionMode = useVirtualInputStore((state) => state.regionMode);
  const latches = useMemo<Record<VirtualLatchId, boolean>>(
    () => ({ boost, shift, ctrl, drill, regionMode }),
    [boost, ctrl, drill, regionMode, shift],
  );

  const [panel, setPanel] = useState<"tool-picker" | "more" | null>(null);
  const verticalRef = useRef<{ up: boolean; down: boolean }>({ up: false, down: false });
  /**
   * How many camera controls (move stick, look pad) are held right now. Two
   * thumbs on both at once is the ordinary posture, so a per-control flag would
   * let the first release re-arm the canvas under a finger still resting on it.
   */
  const cameraHoldsRef = useRef(0);

  const zeroCamera = useCallback(() => {
    verticalRef.current = { up: false, down: false };
    cameraHoldsRef.current = 0;
    const camera = host.current;
    if (!camera) return;
    camera.setVirtualMove(0, 0);
    camera.setVirtualVertical(0);
    camera.setVirtualStickActive(false);
  }, [host]);

  const onCameraHold = useCallback((held: boolean) => {
    cameraHoldsRef.current = Math.max(0, cameraHoldsRef.current + (held ? 1 : -1));
    host.current?.setVirtualStickActive(cameraHoldsRef.current > 0);
  }, [host]);

  // The scene keys touch-only gestures on the overlay being present. (The
  // layout-editing latch is cleared by the app when the overlay cannot show,
  // not here: StrictMode's mount-unmount-mount would close the editor the
  // moment it opened.)
  useEffect(() => {
    useVirtualInputStore.getState().setOverlayMounted(true);
    return () => useVirtualInputStore.getState().setOverlayMounted(false);
  }, []);

  // Entering the layout editor removes the live controls from the tree, so the
  // finger that is holding one never reports its release: zero here instead.
  useEffect(() => {
    if (!layoutEditing) return;
    setPanel(null);
    zeroCamera();
  }, [layoutEditing, zeroCamera]);

  useEffect(() => () => zeroCamera(), [zeroCamera]);

  const availabilityOf = useCallback(
    (id: VirtualControlId) => virtualControlAvailability(id, context),
    [context],
  );

  const placed = useMemo<PlacedControl[]>(() => VIRTUAL_CONTROLS.map((definition) => {
    const placement = effectivePlacement(layouts, orientation, definition.id);
    const size = controlSize(definition.id, placement.scale, globalScale, layoutScale);
    const availability = virtualControlAvailability(definition.id, context);
    return {
      definition,
      rect: placedRect(placement, size, stage, layoutScale),
      opacity: placement.opacity * globalOpacity,
      hidden: availability === "hidden" || placement.hidden,
      disabled: availability === "disabled",
    };
  }), [context, globalOpacity, globalScale, layoutScale, layouts, orientation, stage]);

  const runDefinition = useCallback((
    definition: VirtualControlDefinition,
    repeat: boolean,
    element: HTMLElement | null,
    rect: PlacedRect,
  ) => {
    if (definition.command) {
      actions.runCommand(definition.command, { repeat });
      return;
    }
    if (definition.id === "inspector") {
      if (!repeat) actions.toggleSelectionPanel();
      return;
    }
    // 菜单 has no command of its own: it opens the edit menu where it sits.
    actions.openMenu(controlCentrePoint(element, rect));
  }, [actions]);

  const onHold = useCallback((vertical: 1 | -1, held: boolean) => {
    const next = { ...verticalRef.current };
    if (vertical === 1) next.up = held;
    else next.down = held;
    verticalRef.current = next;
    host.current?.setVirtualVertical((next.up ? 1 : 0) - (next.down ? 1 : 0));
  }, [host]);

  const openPanel = useCallback((id: "tool-picker" | "more") => {
    setPanel((current) => (current === id ? null : id));
  }, []);

  const visible = useMemo(() => placed.filter((entry) => !entry.hidden), [placed]);
  const panelOwner = panel === null ? null : visible.find((entry) => entry.definition.id === panel) ?? null;

  // A panel whose opener has gone (left edit mode, hidden in the layout) is
  // closed, not parked: otherwise it would pop open by itself the moment the
  // opener came back.
  const panelOrphaned = panel !== null && panelOwner === null;
  useEffect(() => {
    if (panelOrphaned) setPanel(null);
  }, [panelOrphaned]);

  // The app's viewport dock moves to the top edge beside the overlay; tell it
  // how much of that edge the visible controls occupy, so it sits between them
  // instead of on top of 撤销 or 更多. Written onto the stage the dock shares
  // with this overlay, and taken back off when the overlay goes.
  const dockBand = useMemo(
    () => dockBandInsets(layoutEditing ? [] : visible.map((entry) => entry.rect), stage),
    [layoutEditing, stage, visible],
  );
  useLayoutEffect(() => {
    const stageNode = rootRef.current?.parentElement;
    if (!stageNode) return;
    stageNode.style.setProperty("--virtual-dock-left", `${dockBand.left}px`);
    stageNode.style.setProperty("--virtual-dock-right", `${dockBand.right}px`);
    return () => {
      stageNode.style.removeProperty("--virtual-dock-left");
      stageNode.style.removeProperty("--virtual-dock-right");
    };
  }, [dockBand.left, dockBand.right]);

  return <div className="virtual-controls" data-orientation={orientation} ref={rootRef}>
    {layoutEditing ? <VirtualLayoutEditor stage={stage} orientation={orientation} /> : <>
      {visible.map((entry) => {
        const { definition, rect, opacity, disabled } = entry;
        switch (definition.kind) {
          case "stick":
            return <VirtualStick
              key={definition.id}
              definition={definition}
              rect={rect}
              opacity={opacity}
              disabled={disabled}
              host={host}
              onCameraHold={onCameraHold}
            />;
          case "pad":
            return <VirtualLookPad
              key={definition.id}
              definition={definition}
              rect={rect}
              opacity={opacity}
              disabled={disabled}
              host={host}
              onCameraHold={onCameraHold}
            />;
          case "hold":
            return <VirtualHoldButton
              key={definition.id}
              definition={definition}
              rect={rect}
              opacity={opacity}
              disabled={disabled}
              onHold={onHold}
            />;
          case "toggle":
            return <VirtualToggleButton
              key={definition.id}
              definition={definition}
              rect={rect}
              opacity={opacity}
              disabled={disabled}
              on={definition.latch ? latches[definition.latch] : false}
              onToggle={() => {
                if (definition.latch) toggleLatch(definition.latch);
              }}
            />;
          case "speed":
            return <VirtualSpeedControl
              key={definition.id}
              definition={definition}
              rect={rect}
              opacity={opacity}
              disabled={disabled}
              host={host}
            />;
          case "dpad":
            return <VirtualNudgePad
              key={definition.id}
              definition={definition}
              rect={rect}
              opacity={opacity}
              disabled={disabled}
              run={(command, repeat) => actions.runCommand(command, { repeat })}
            />;
          case "tools":
          case "more":
            return <VirtualPanelButton
              key={definition.id}
              definition={definition}
              rect={rect}
              opacity={opacity}
              disabled={disabled}
              open={panel === definition.id}
              onOpen={() => openPanel(definition.id === "more" ? "more" : "tool-picker")}
            />;
          default:
            return <VirtualTapButton
              key={definition.id}
              definition={definition}
              rect={rect}
              opacity={opacity}
              disabled={disabled}
              run={(repeat, element) => runDefinition(definition, repeat, element, rect)}
            />;
        }
      })}
      {panelOwner && panel === "tool-picker" ? <VirtualToolPicker
        style={panelStyle(panelOwner.rect, stage, TOOL_PICKER_WIDTH)}
        tool={context.tool}
        disabled={panelOwner.disabled}
        onSelect={(command) => actions.runCommand(command, { repeat: false })}
        onClose={() => setPanel(null)}
      /> : null}
      {panelOwner && panel === "more" ? <VirtualMoreSheet
        style={panelStyle(panelOwner.rect, stage, moreSheetWidth(stage))}
        context={context}
        latches={latches}
        availabilityOf={availabilityOf}
        onRunDefinition={(definition, element) => runDefinition(definition, false, element, panelOwner.rect)}
        onToggleLatch={toggleLatch}
        onEditLayout={() => useVirtualInputStore.getState().setLayoutEditing(true)}
        onHelp={() => actions.openHelp()}
        onClose={() => setPanel(null)}
      /> : null}
    </>}
  </div>;
}
