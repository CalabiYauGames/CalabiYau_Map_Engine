// 中文：虚拟按键的临时状态——修饰键/区域/钻取锁存、布局编辑开关；不持久化。
import { create } from "zustand";
import type { VirtualLatchId } from "../ui/virtual/virtualControlTypes";

/**
 * Session-only latches that stand in for keys a phone does not have.
 *
 * Read synchronously at gesture time by `SceneController` (Shift / Ctrl /
 * region mode) and by `App` (drill), the same way they read the shortcut
 * store, so no React effect has to mirror them into the renderer. Every latch
 * defaults to off, and only the touch overlay ever turns one on, so a desktop
 * session reads exactly the values it always had: none.
 */
export interface VirtualInputState {
  boost: boolean;
  shift: boolean;
  ctrl: boolean;
  drill: boolean;
  regionMode: boolean;
  /** The layout editor is open; the overlay stops driving the camera and commands. */
  layoutEditing: boolean;
  /**
   * The overlay is on screen. Touch gestures that only make sense beside the
   * virtual controls (one-finger look while browsing) are keyed on this, so a
   * device or user without the overlay keeps the touch behaviour it had.
   */
  overlayMounted: boolean;
  setLatch(latch: VirtualLatchId, value: boolean): void;
  toggleLatch(latch: VirtualLatchId): void;
  /** Drop the editor latches (Shift, Ctrl, drill, region mode); boost is a camera latch and survives. */
  resetEditLatches(): void;
  setLayoutEditing(value: boolean): void;
  setOverlayMounted(value: boolean): void;
}

export const useVirtualInputStore = create<VirtualInputState>()((set) => ({
  boost: false,
  shift: false,
  ctrl: false,
  drill: false,
  regionMode: false,
  layoutEditing: false,
  overlayMounted: false,
  setLatch: (latch, value) => set({ [latch]: value } as Pick<VirtualInputState, VirtualLatchId>),
  toggleLatch: (latch) => set((state) => ({ [latch]: !state[latch] } as Pick<VirtualInputState, VirtualLatchId>)),
  resetEditLatches: () => set({ shift: false, ctrl: false, drill: false, regionMode: false }),
  setLayoutEditing: (layoutEditing) => set({ layoutEditing }),
  setOverlayMounted: (overlayMounted) => set({ overlayMounted }),
}));

/** Modifier keys a virtual latch adds to a pointer press; all false on desktop. */
export function virtualModifierLatches(): { shift: boolean; ctrl: boolean } {
  const { shift, ctrl } = useVirtualInputStore.getState();
  return { shift, ctrl };
}

/**
 * Whether the camera should be boosted by the overlay's 加速 latch.
 *
 * Only while the overlay is on screen: the latch outlives an unmount (it is a
 * camera latch), but with no button left to switch it off it must not keep
 * the camera fast. Read by the scene itself, so a controller built later --
 * a rebuilt viewport -- picks the latch up without the overlay re-sending it.
 */
// 中文：加速锁存是否生效——仅在虚拟按键层挂载时。
export function virtualBoostActive(state: Pick<VirtualInputState, "boost" | "overlayMounted">): boolean {
  return state.boost && state.overlayMounted;
}
