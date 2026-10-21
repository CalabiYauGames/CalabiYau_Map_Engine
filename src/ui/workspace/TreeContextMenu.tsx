// 中文：文件树/工程预览共用的右键菜单：固定定位、边界夹取与键盘导航。
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface TreeMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  shortcut?: string;
  /** Destructive, so it is coloured as such and sits at the bottom. */
  danger?: boolean;
  disabled?: boolean;
  /** Draw a divider above this item. */
  separated?: boolean;
  run(): void;
}

interface TreeContextMenuProps {
  /** Viewport coordinates of the click that opened it. */
  x: number;
  y: number;
  items: TreeMenuItem[];
  /** The menu button or row that should regain keyboard focus on dismissal. */
  returnFocusTo?: HTMLElement | null;
  /** Accessible name when the shared menu is used outside the file tree. */
  ariaLabel?: string;
  onClose(): void;
}

export interface TreeMenuSafeArea {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface TreeMenuViewport {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface TreeMenuPlacement {
  left: number;
  top: number;
  maxWidth: number;
  maxHeight: number;
}

const TREE_MENU_MIN_WIDTH = 178;

function viewportSpan(origin: number, size: number, startInset: number, endInset: number, margin: number) {
  const end = origin + Math.max(1, size);
  const start = Math.min(end - 1, Math.max(origin, origin + Math.max(0, startInset) + margin));
  return {
    start,
    end: Math.max(start + 1, Math.min(end, end - Math.max(0, endInset) - margin)),
  };
}

/** Keep a fixed menu inside the live visual viewport and every device safe area. */
export function clampTreeMenuPlacement(
  point: { x: number; y: number },
  menu: { width: number; height: number },
  viewport: TreeMenuViewport,
  safeArea: Partial<TreeMenuSafeArea> = {},
  margin = 4,
): TreeMenuPlacement {
  const horizontal = viewportSpan(viewport.left, viewport.width, safeArea.left ?? 0, safeArea.right ?? 0, margin);
  const vertical = viewportSpan(viewport.top, viewport.height, safeArea.top ?? 0, safeArea.bottom ?? 0, margin);
  const maxWidth = horizontal.end - horizontal.start;
  const width = Math.min(Math.max(1, menu.width), maxWidth);
  const maxHeight = vertical.end - vertical.start;
  const height = Math.min(Math.max(1, menu.height), maxHeight);
  return {
    left: Math.max(horizontal.start, Math.min(point.x, horizontal.end - width)),
    top: Math.max(vertical.start, Math.min(point.y, vertical.end - height)),
    maxWidth,
    maxHeight,
  };
}

function cssPixels(style: CSSStyleDeclaration, property: string): number {
  const value = Number.parseFloat(style.getPropertyValue(property));
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function safeAreaInsets(): TreeMenuSafeArea {
  const style = window.getComputedStyle(document.documentElement);
  return {
    top: cssPixels(style, "--app-safe-area-top"),
    right: cssPixels(style, "--app-safe-area-right"),
    bottom: cssPixels(style, "--app-safe-area-bottom"),
    left: cssPixels(style, "--app-safe-area-left"),
  };
}

function viewportMetrics(): TreeMenuViewport {
  const viewport = window.visualViewport;
  return viewport
    ? { left: viewport.offsetLeft, top: viewport.offsetTop, width: viewport.width, height: viewport.height }
    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
}

/**
 * The map tree's right-click menu.
 *
 * Positioned `fixed` rather than portalled: the tree scrolls, and an absolutely
 * positioned menu inside it would be clipped by that scroll box and would slide
 * away from the row it belongs to. No ancestor here carries a transform, so
 * fixed coordinates are the viewport's and the menu stays put.
 *
 * It closes on anything that could move the rows out from under it -- a scroll,
 * a resize, a click elsewhere -- because a menu pointing at the wrong file is
 * worse than no menu.
 */
export function TreeContextMenu({ x, y, items, returnFocusTo, ariaLabel = "地图文件操作", onClose }: TreeContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{
    left: number;
    top: number;
    maxWidth?: number;
    maxHeight?: number;
  }>({ left: x, top: y });

  // Measured rather than guessed: the menu is as tall as the commands the
  // selection allows, so a fixed offset would hang off the bottom for some
  // selections and not others.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    setPlacement(clampTreeMenuPlacement(
      { x, y },
      {
        width: Math.max(rect.width, menu.scrollWidth),
        height: Math.max(rect.height, menu.scrollHeight),
      },
      viewportMetrics(),
      safeAreaInsets(),
    ));
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [items, x, y]);

  useEffect(() => {
    const viewport = window.visualViewport;
    const close = (restoreFocus: boolean): void => {
      onClose();
      if (restoreFocus && returnFocusTo?.isConnected) returnFocusTo.focus();
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[data-shortcut-help="true"]')) return;
      // Stopped here so the panel's own Escape (clear the selection) does not
      // also fire on the press that only meant "put this menu away".
      // 中文：Escape 只关闭菜单并把焦点还给触发元素。
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    const onScroll = (event: Event): void => {
      // On a short touch viewport the menu is itself a scroll container. Only
      // movement outside it can make the menu point at the wrong tree row.
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    viewport?.addEventListener("resize", onClose);
    viewport?.addEventListener("scroll", onClose);
    document.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
      viewport?.removeEventListener("resize", onClose);
      viewport?.removeEventListener("scroll", onClose);
      document.removeEventListener("scroll", onScroll, true);
    };
  }, [onClose, returnFocusTo]);

  function moveFocus(from: HTMLElement, delta: number): void {
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    if (!buttons.length) return;
    const index = buttons.indexOf(from as HTMLButtonElement);
    buttons[(index + delta + buttons.length) % buttons.length].focus();
  }

  return <div
    className="tree-menu"
    role="menu"
    aria-label={ariaLabel}
    ref={menuRef}
    style={{
      left: placement.left,
      top: placement.top,
      minWidth: placement.maxWidth === undefined ? undefined : Math.min(TREE_MENU_MIN_WIDTH, placement.maxWidth),
      maxWidth: placement.maxWidth,
      maxHeight: placement.maxHeight,
    }}
    onKeyDown={(event) => {
      if (event.key === "Tab") {
        // Return to the invoking row before the browser performs its ordinary
        // Tab movement, so focus continues from a stable element after unmount.
        // 中文：Tab 前先回到触发元素，避免卸载后焦点丢失。
        onClose();
        if (returnFocusTo?.isConnected) returnFocusTo.focus();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      moveFocus(event.target as HTMLElement, event.key === "ArrowDown" ? 1 : -1);
    }}
  >
    {items.map((item, index) => <button
      key={item.id}
      className={`tree-menu-item${item.danger ? " is-danger" : ""}${item.separated ? " is-separated" : ""}`}
      type="button"
      role="menuitem"
      tabIndex={!item.disabled && index === items.findIndex((candidate) => !candidate.disabled) ? 0 : -1}
      disabled={item.disabled}
      onClick={() => {
        onClose();
        if (returnFocusTo?.isConnected) returnFocusTo.focus();
        item.run();
      }}
    >
      <span className="tree-menu-icon" aria-hidden="true">{item.icon}</span>
      <span className="tree-menu-label">{item.label}</span>
      {item.shortcut ? <span className="tree-menu-shortcut" aria-hidden="true">{item.shortcut}</span> : null}
    </button>)}
  </div>;
}
