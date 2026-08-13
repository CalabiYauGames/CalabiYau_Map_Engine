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
  onClose(): void;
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
export function TreeContextMenu({ x, y, items, onClose }: TreeContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<{ left: number; top: number }>({ left: x, top: y });

  // Measured rather than guessed: the menu is as tall as the commands the
  // selection allows, so a fixed offset would hang off the bottom for some
  // selections and not others.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const { width, height } = menu.getBoundingClientRect();
    setPlacement({
      left: Math.max(4, Math.min(x, window.innerWidth - width - 4)),
      top: Math.max(4, Math.min(y, window.innerHeight - height - 4)),
    });
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [items, x, y]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (document.querySelector('[data-shortcut-help="true"]')) return;
      // Stopped here so the panel's own Escape (clear the selection) does not
      // also fire on the press that only meant "put this menu away".
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    document.addEventListener("scroll", onClose, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
      document.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  function moveFocus(from: HTMLElement, delta: number): void {
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
    if (!buttons.length) return;
    const index = buttons.indexOf(from as HTMLButtonElement);
    buttons[(index + delta + buttons.length) % buttons.length].focus();
  }

  return <div
    className="tree-menu"
    role="menu"
    aria-label="地图文件操作"
    ref={menuRef}
    style={{ left: placement.left, top: placement.top }}
    onKeyDown={(event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      moveFocus(event.target as HTMLElement, event.key === "ArrowDown" ? 1 : -1);
    }}
  >
    {items.map((item) => <button
      key={item.id}
      className={`tree-menu-item${item.danger ? " is-danger" : ""}${item.separated ? " is-separated" : ""}`}
      type="button"
      role="menuitem"
      disabled={item.disabled}
      onClick={() => { onClose(); item.run(); }}
    >
      <span className="tree-menu-icon" aria-hidden="true">{item.icon}</span>
      <span className="tree-menu-label">{item.label}</span>
      {item.shortcut ? <span className="tree-menu-shortcut" aria-hidden="true">{item.shortcut}</span> : null}
    </button>)}
  </div>;
}
