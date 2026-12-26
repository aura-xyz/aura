import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

export interface SelectOption {
  value: string;
  label: string;
  /** 悬浮提示；缺省用 label（长文本被截断时仍可读全） */
  title?: string;
  disabled?: boolean;
}

interface Props {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  /** 下拉面板最大高度，超出后内部滚动 */
  maxHeight?: number;
  className?: string;
  "aria-label"?: string;
  disabled?: boolean;
  id?: string;
  /** 触发器悬浮提示；缺省显示当前选项完整文本 */
  title?: string;
}

interface PanelPos {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

const VIEWPORT_MARGIN = 12;
const PANEL_GAP = 6;
const PANEL_MIN_WIDTH = 160;
const PANEL_MIN_HEIGHT = 80;

/**
 * 设计系统风格的下拉选择器（v0.10.0 第 5 批重写）。
 *
 * 统一触发器与弹层视觉：`rounded-md border-default bg-elevated` 触发器、
 * `rounded-lg border-subtle shadow-md` 弹层、14px 线性图标、`primary-50`
 * 选中/高亮态；键盘支持 ↑↓ / Enter / Esc / Home / End，点击外部关闭。
 *
 * 弹层通过 Portal + fixed 定位挂到 body，避免被设置卡片 / 表单的
 * `overflow-hidden` 裁切；按视口上下空间自动翻转并限高滚动。
 */
export default function Select({
  value,
  options,
  onChange,
  maxHeight = 320,
  className = "",
  "aria-label": ariaLabel,
  disabled,
  id,
  title,
}: Props) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [pos, setPos] = useState<PanelPos | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;

  const current = options.find((o) => o.value === value);
  const displayLabel = current?.label ?? (value || "—");
  const enabledIndexes = options
    .map((o, i) => (o.disabled ? -1 : i))
    .filter((i) => i >= 0);

  function selectedIndex(): number {
    const i = options.findIndex((o) => o.value === value && !o.disabled);
    return i >= 0 ? i : (enabledIndexes[0] ?? -1);
  }

  function openMenu() {
    if (disabled) return;
    setActiveIndex(selectedIndex());
    setOpen(true);
  }

  function closeMenu(refocus = false) {
    setOpen(false);
    setActiveIndex(-1);
    if (refocus) triggerRef.current?.focus();
  }

  function commit(index: number) {
    const option = options[index];
    if (!option || option.disabled) return;
    if (option.value !== value) onChange(option.value);
    closeMenu(true);
  }

  function moveActive(dir: 1 | -1) {
    if (enabledIndexes.length === 0) return;
    const posInEnabled = enabledIndexes.indexOf(activeIndex);
    if (posInEnabled < 0) {
      setActiveIndex(dir > 0 ? enabledIndexes[0] : enabledIndexes[enabledIndexes.length - 1]);
      return;
    }
    const next =
      (posInEnabled + dir + enabledIndexes.length) % enabledIndexes.length;
    setActiveIndex(enabledIndexes[next]);
  }

  function onTriggerKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        if (!open) openMenu();
        else moveActive(1);
        break;
      case "ArrowUp":
        e.preventDefault();
        if (!open) openMenu();
        else moveActive(-1);
        break;
      case "Home":
        if (!open) break;
        e.preventDefault();
        if (enabledIndexes.length) setActiveIndex(enabledIndexes[0]);
        break;
      case "End":
        if (!open) break;
        e.preventDefault();
        if (enabledIndexes.length)
          setActiveIndex(enabledIndexes[enabledIndexes.length - 1]);
        break;
      case "Enter":
      case " ":
        e.preventDefault();
        if (!open) openMenu();
        else if (activeIndex >= 0) commit(activeIndex);
        break;
      case "Escape":
        if (!open) break;
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        break;
      case "Tab":
        if (open) closeMenu();
        break;
      default:
        break;
    }
  }

  // 点击外部 / Esc 关闭（弹层在 portal 中，需同时排除触发器与面板）。
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
      setActiveIndex(-1);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        setActiveIndex(-1);
        triggerRef.current?.focus();
      }
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // fixed + Portal 定位：按视口空间自动向上/向下展开并限高。
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    function place() {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(
        Math.max(rect.width, PANEL_MIN_WIDTH),
        Math.max(PANEL_MIN_WIDTH, vw - VIEWPORT_MARGIN * 2),
      );
      const left = Math.max(
        VIEWPORT_MARGIN,
        Math.min(rect.left, vw - VIEWPORT_MARGIN - width),
      );
      const naturalHeight = Math.min(
        Math.max(panel?.scrollHeight || maxHeight, PANEL_MIN_HEIGHT),
        maxHeight,
      );
      const spaceBelow = vh - rect.bottom - PANEL_GAP - VIEWPORT_MARGIN;
      const spaceAbove = rect.top - PANEL_GAP - VIEWPORT_MARGIN;
      const openUp = spaceBelow < naturalHeight && spaceAbove > spaceBelow;
      const available = Math.max(PANEL_MIN_HEIGHT, openUp ? spaceAbove : spaceBelow);
      const cap = Math.min(maxHeight, available);
      setPos(
        openUp
          ? {
              left,
              width,
              bottom: Math.max(VIEWPORT_MARGIN, vh - rect.top + PANEL_GAP),
              maxHeight: cap,
            }
          : {
              left,
              width,
              top: Math.max(VIEWPORT_MARGIN, rect.bottom + PANEL_GAP),
              maxHeight: cap,
            },
      );
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, maxHeight]);

  // 键盘高亮项滚动到可见区域。
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = document.getElementById(optionId(activeIndex));
    el?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIndex]);

  const panelStyle: CSSProperties = pos
    ? {
        position: "fixed",
        left: pos.left,
        width: pos.width,
        top: pos.top,
        bottom: pos.bottom,
        maxHeight: pos.maxHeight,
      }
    : {
        position: "fixed",
        left: 0,
        top: 0,
        visibility: "hidden",
        maxHeight,
      };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={
          open && activeIndex >= 0 ? optionId(activeIndex) : undefined
        }
        aria-label={ariaLabel}
        disabled={disabled}
        title={title ?? displayLabel}
        onClick={() => (open ? closeMenu() : openMenu())}
        onKeyDown={onTriggerKeyDown}
        className={`flex w-full items-center gap-1.5 rounded-md border border-default bg-elevated px-2.5 py-1.5 text-left text-sm text-primary transition-colors hover:bg-subtle focus-visible:border-primary-500/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-500/20 disabled:cursor-not-allowed disabled:opacity-50 ${
          open ? "border-primary-500/45 ring-2 ring-primary-500/15" : ""
        } ${className}`}
      >
        <span className="min-w-0 flex-1 truncate text-left">{displayLabel}</span>
        <ChevronDown
          size={14}
          aria-hidden
          className={`shrink-0 text-secondary transition-transform duration-150 ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={panelRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            style={panelStyle}
            onMouseDown={(e) => e.preventDefault()}
            className="z-50 overflow-y-auto overscroll-contain rounded-lg border border-subtle bg-elevated p-1.5 shadow-md"
          >
            {options.map((option, i) => {
              const selected = option.value === value;
              const active = i === activeIndex;
              return (
                <button
                  key={option.value}
                  id={optionId(i)}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  aria-disabled={option.disabled || undefined}
                  disabled={option.disabled}
                  title={option.title ?? option.label}
                  onMouseEnter={() => {
                    if (!option.disabled) setActiveIndex(i);
                  }}
                  onClick={() => commit(i)}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm transition-colors ${
                    selected
                      ? "bg-primary-50 font-medium text-primary"
                      : active
                        ? "bg-primary-50/60 text-primary"
                        : "text-primary hover:bg-primary-50"
                  } ${
                    active ? "ring-1 ring-inset ring-primary-500/25" : ""
                  } ${option.disabled ? "cursor-not-allowed opacity-40" : ""}`}
                >
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  <span className="flex w-4 shrink-0 justify-end">
                    {selected && (
                      <Check
                        size={14}
                        className="text-primary-500"
                        aria-hidden
                      />
                    )}
                  </span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </div>
  );
}
