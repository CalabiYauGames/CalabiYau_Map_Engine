// 中文：MOSA 角色名/ID 组合框：搜索、键盘导航、中文输入法守卫与浮层定位。
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  formatMosaRoleLabel,
  MOSA_ROLES,
  type MosaRoleMetadata,
} from "../../tools/mosaMetadata";
import { MOSA_INT32_MAX } from "../../tools/mosaSettings";
import { useInputInterfaceMode } from "../inputInterface";

export const MOSA_ROLE_SUGGESTION_LIMIT = 50;

export interface MosaRoleSearchResult {
  options: readonly MosaRoleMetadata[];
  total: number;
}

function normalized(text: string): string {
  return text.normalize("NFKC").trim().toLocaleLowerCase();
}

/** Parse only an explicit base-10 role ID. Search text must never become 0/NaN. */
export function parseMosaRoleIdInput(text: string): number | null {
  const candidate = text.trim();
  if (!/^\d+$/u.test(candidate)) return null;
  const value = Number(candidate);
  return Number.isSafeInteger(value) && value >= 0 && value <= MOSA_INT32_MAX ? value : null;
}

/**
 * Search localized role names and decimal IDs while keeping duplicate names
 * independently selectable by ID. Exact and prefix matches lead the results.
 */
export function searchMosaRoles(
  roles: readonly MosaRoleMetadata[],
  query: string,
  limit = MOSA_ROLE_SUGGESTION_LIMIT,
): MosaRoleSearchResult {
  const term = normalized(query);
  const ranked = roles.flatMap((role, sourceIndex) => {
    if (!term) return [{ role, sourceIndex, rank: 6 }];
    const name = normalized(role.name);
    const id = String(role.roleId);
    let rank: number | null = null;
    if (id === term) rank = 0;
    else if (name === term) rank = 1;
    else if (name.startsWith(term)) rank = 2;
    else if (id.startsWith(term)) rank = 3;
    else if (name.includes(term)) rank = 4;
    else if (id.includes(term)) rank = 5;
    return rank === null ? [] : [{ role, sourceIndex, rank }];
  });
  ranked.sort((left, right) => left.rank - right.rank || left.sourceIndex - right.sourceIndex);
  const safeLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : MOSA_ROLE_SUGGESTION_LIMIT;
  return {
    options: ranked.slice(0, safeLimit).map(({ role }) => role),
    total: ranked.length,
  };
}

interface PopupPosition extends CSSProperties {
  maxHeight: number;
}

interface MosaRoleComboboxProps {
  label: string;
  value: number;
  invalid?: boolean;
  excludedRoleIds?: ReadonlySet<number>;
  onChange(roleId: number): void;
}

function popupPosition(input: HTMLInputElement): PopupPosition {
  const rect = input.getBoundingClientRect();
  const visualViewport = window.visualViewport;
  const viewportLeft = visualViewport?.offsetLeft ?? 0;
  const viewportTop = visualViewport?.offsetTop ?? 0;
  const viewportWidth = visualViewport?.width || window.innerWidth || 1024;
  const viewportHeight = visualViewport?.height || window.innerHeight || 768;
  const viewportRight = viewportLeft + viewportWidth;
  const viewportBottom = viewportTop + viewportHeight;
  const margin = 8;
  const gap = 4;
  const width = Math.min(Math.max(rect.width, 260), Math.max(0, viewportWidth - margin * 2));
  const left = Math.min(
    Math.max(rect.left, viewportLeft + margin),
    Math.max(viewportLeft + margin, viewportRight - width - margin),
  );
  const below = Math.max(0, viewportBottom - rect.bottom - margin - gap);
  const above = Math.max(0, rect.top - viewportTop - margin - gap);
  const placeAbove = below < 160 && above > below;
  const available = placeAbove ? above : below;
  const maxHeight = Math.max(48, Math.min(280, available || 280, viewportHeight - margin * 2));
  const top = placeAbove
    ? Math.max(viewportTop + margin, rect.top - maxHeight - gap)
    : Math.min(rect.bottom + gap, Math.max(viewportTop + margin, viewportBottom - maxHeight - margin));
  return { position: "fixed", top, left, width, maxHeight };
}

/** Accessible name/ID combobox used only for MOSA role multiplier rows. */
export function MosaRoleCombobox(props: MosaRoleComboboxProps) {
  const idPrefix = useId();
  const inputMode = useInputInterfaceMode();
  const inputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const dirtyRef = useRef(false);
  const composingRef = useRef(false);
  const optionPointerRef = useRef(false);
  const finishInputRef = useRef<() => void>(() => undefined);
  const committedLabel = formatMosaRoleLabel(props.value);
  const [text, setText] = useState(committedLabel);
  const [dirty, setDirty] = useState(false);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [position, setPosition] = useState<PopupPosition>({
    position: "fixed",
    top: 0,
    left: 0,
    width: 260,
    maxHeight: 280,
    visibility: "hidden",
  });
  const availableRoles = useMemo(
    () => MOSA_ROLES.filter((role) => role.roleId === props.value || !props.excludedRoleIds?.has(role.roleId)),
    [props.excludedRoleIds, props.value],
  );
  const result = useMemo(
    () => searchMosaRoles(availableRoles, dirty ? text : ""),
    [availableRoles, dirty, text],
  );
  const directRoleId = dirty ? parseMosaRoleIdInput(text) : null;
  const listboxId = `${idPrefix}-listbox`;
  const currentLabelId = `${idPrefix}-current`;
  const statusId = `${idPrefix}-status`;
  const activeOption = activeIndex >= 0 ? result.options[activeIndex] : undefined;
  const activeOptionId = activeOption
    ? `${idPrefix}-option-${activeOption.roleId}-${activeIndex}`
    : undefined;

  useLayoutEffect(() => {
    setText(committedLabel);
    setDirty(false);
    dirtyRef.current = false;
    setOpen(false);
    setActiveIndex(-1);
  }, [committedLabel]);

  useEffect(() => {
    if (!open || !activeOptionId) return;
    const option = document.getElementById(activeOptionId);
    option?.scrollIntoView?.({ block: "nearest" });
  }, [activeOptionId, open]);

  useLayoutEffect(() => {
    if (!open || !inputRef.current) return;
    const update = (): void => {
      if (inputRef.current) setPosition(popupPosition(inputRef.current));
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener("resize", update);
    visualViewport?.addEventListener("scroll", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
      visualViewport?.removeEventListener("resize", update);
      visualViewport?.removeEventListener("scroll", update);
    };
  }, [open]);

  const restoreCommitted = (): void => {
    setText(committedLabel);
    setDirty(false);
    dirtyRef.current = false;
    setOpen(false);
    setActiveIndex(-1);
  };

  const choose = (roleId: number): void => {
    optionPointerRef.current = false;
    if (roleId !== props.value) props.onChange(roleId);
    setText(formatMosaRoleLabel(roleId));
    setDirty(false);
    dirtyRef.current = false;
    setOpen(false);
    setActiveIndex(-1);
  };

  const finishInput = (): void => {
    const parsed = dirty ? parseMosaRoleIdInput(text) : null;
    if (parsed !== null) choose(parsed);
    else restoreCommitted();
  };
  finishInputRef.current = finishInput;

  useEffect(() => {
    if (!open) return;
    const closeFromOutside = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (inputRef.current?.contains(target) || popupRef.current?.contains(target)) return;
      finishInputRef.current();
    };
    document.addEventListener("pointerdown", closeFromOutside, true);
    return () => document.removeEventListener("pointerdown", closeFromOutside, true);
  }, [open]);

  const moveActive = (event: ReactKeyboardEvent<HTMLInputElement>, offset: -1 | 1): void => {
    event.preventDefault();
    event.stopPropagation();
    setOpen(true);
    if (result.options.length === 0) {
      setActiveIndex(-1);
      return;
    }
    setActiveIndex((current) => {
      if (current < 0) return offset > 0 ? 0 : result.options.length - 1;
      return (current + offset + result.options.length) % result.options.length;
    });
  };

  const status = (() => {
    if (!open) return `当前选择：${committedLabel}`;
    if (!dirty) return `共 ${result.total} 个角色，可输入名称或角色 ID 筛选`;
    if (!text.trim()) return "尚未输入搜索内容；清空不会修改当前角色";
    if (activeOption) return `按 Enter 选择 ${activeOption.name}（ID ${activeOption.roleId}）`;
    if (directRoleId !== null) {
      return `按 Enter 或移开焦点使用 ${formatMosaRoleLabel(directRoleId)}`;
    }
    if (result.total === 0) return "没有匹配的角色；搜索文本不会修改当前角色";
    if (result.total > result.options.length) {
      return `找到 ${result.total} 个角色，仅显示前 ${result.options.length} 个`;
    }
    return `找到 ${result.total} 个角色`;
  })();
  const searchInvalid = dirty && text.trim().length > 0 && directRoleId === null && result.total === 0;

  const popup = open ? createPortal(
    <div
      ref={popupRef}
      className="mosa-role-options-popup"
      style={position}
      data-mosa-role-options="true"
      data-input-mode={inputMode}
      onMouseDown={(event) => event.stopPropagation()}
    >
      <ul id={listboxId} role="listbox" aria-label={`${props.label}候选`}>
        {result.options.map((role, index) => {
          const optionId = `${idPrefix}-option-${role.roleId}-${index}`;
          return <li
            id={optionId}
            className="mosa-role-option"
            key={`${role.roleId}-${index}`}
            role="option"
            aria-selected={index === activeIndex}
            onPointerDown={(event) => {
              optionPointerRef.current = true;
              // Keep the input focused for mouse selection without blocking a
              // finger from vertically scrolling a long list of candidates.
              if (event.pointerType === "mouse") event.preventDefault();
            }}
            onPointerUp={() => {
              window.setTimeout(() => { optionPointerRef.current = false; }, 0);
            }}
            onPointerCancel={() => { optionPointerRef.current = false; }}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose(role.roleId)}
          >
            <span>{role.name}</span>
            <small>ID {role.roleId}</small>
          </li>;
        })}
        {result.total === 0 ? <li className="mosa-role-option-empty" role="presentation">
          没有匹配的角色；也可直接输入数值 ID
        </li> : null}
      </ul>
    </div>,
    document.body,
  ) : null;

  return <div className="mosa-role-combobox">
    <input
      ref={inputRef}
      className="setting-number mosa-role-combobox-input"
      type="text"
      inputMode="search"
      autoComplete="off"
      spellCheck={false}
      role="combobox"
      aria-label={props.label}
      aria-autocomplete="list"
      aria-expanded={open}
      aria-controls={listboxId}
      aria-activedescendant={open ? activeOptionId : undefined}
      aria-describedby={`${currentLabelId} ${statusId}`}
      aria-invalid={props.invalid || searchInvalid || undefined}
      value={text}
      onFocus={(event) => {
        setOpen(true);
        const selected = result.options.findIndex((role) => role.roleId === props.value);
        setActiveIndex(selected);
        if (!dirty) event.currentTarget.select();
      }}
      onChange={(event) => {
        const nextText = event.currentTarget.value;
        const nextResult = searchMosaRoles(availableRoles, nextText);
        const nextDirectRoleId = parseMosaRoleIdInput(nextText);
        setText(nextText);
        setDirty(true);
        dirtyRef.current = true;
        setOpen(true);
        setActiveIndex(nextText.trim().length > 0
          && nextDirectRoleId === null
          && nextResult.options.length > 0
          ? 0
          : -1);
      }}
      onBlur={() => {
        if (optionPointerRef.current) return;
        if (!dirtyRef.current) {
          setOpen(false);
          setActiveIndex(-1);
          return;
        }
        finishInput();
      }}
      onCompositionStart={(event) => {
        composingRef.current = true;
        event.currentTarget.dataset.mosaRoleComposing = "true";
      }}
      onCompositionEnd={(event) => {
        composingRef.current = false;
        delete event.currentTarget.dataset.mosaRoleComposing;
      }}
      onKeyDown={(event) => {
        // 中文：输入法组合中不处理方向键/回车，避免打断候选词。
        if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "ArrowDown") {
          moveActive(event, 1);
          return;
        }
        if (event.key === "ArrowUp") {
          moveActive(event, -1);
          return;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          event.stopPropagation();
          if (activeOption) choose(activeOption.roleId);
          else if (directRoleId !== null) choose(directRoleId);
          return;
        }
        if (event.key === "Escape" && (open || dirty)) {
          event.preventDefault();
          event.stopPropagation();
          restoreCommitted();
          return;
        }
        if (event.key === "Tab") {
          finishInput();
        }
      }}
    />
    <span id={currentLabelId} className={`mosa-role-name${dirty ? "" : " is-idle"}`}>{committedLabel}</span>
    <span
      id={statusId}
      className={`mosa-role-search-status${open ? "" : " is-idle"}`}
      role="status"
      aria-live="polite"
    >{status}</span>
    {popup}
  </div>;
}
