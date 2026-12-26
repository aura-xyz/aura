/**
 * 模式后缀切换器（v0.9.0）。
 *
 * 标题区 `Aura` 后紧跟可点击的 `Code ⌄ / Work ⌄`；点击弹出桌面式菜单，
 * 当前模式右侧显示对勾。整个侧栏只剩这一处模式入口，不再占一行大下拉。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import {
  APP_MODE_DESC,
  APP_MODE_LABEL,
  APP_MODE_SUFFIX,
  useAppMode,
  type AppMode,
} from "../lib/appMode";

const MODES: AppMode[] = ["code", "work"];
const MENU_WIDTH = 300;
const MENU_GAP = 6;
const EDGE = 8;

interface Pos {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
}

export default function ModeSwitcher({ className = "" }: { className?: string }) {
  const [mode, setMode] = useAppMode();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<Pos | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    function place() {
      const r = triggerRef.current?.getBoundingClientRect();
      if (!r) return;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = Math.min(MENU_WIDTH, vw - EDGE * 2);
      const left = Math.max(EDGE, Math.min(r.left, vw - EDGE - width));
      const spaceBelow = vh - r.bottom - MENU_GAP - EDGE;
      const openUp = spaceBelow < 180 && r.top > spaceBelow;
      setPos(
        openUp
          ? { left, width, bottom: vh - r.top + MENU_GAP }
          : { left, width, top: r.bottom + MENU_GAP },
      );
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      data-spotlight="mode-switcher"
      className={`inline-flex min-w-0 items-center ${className}`}
    >
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="切换应用模式"
        aria-haspopup="menu"
        aria-expanded={open}
        title={`当前模式：${APP_MODE_LABEL[mode]}`}
        className="inline-flex h-6 shrink-0 items-center gap-0.5 rounded-md px-1 text-base font-semibold leading-5 tracking-[-0.02em] text-primary transition-colors duration-150 hover:bg-subtle"
      >
        <span className="leading-5">{APP_MODE_SUFFIX[mode]}</span>
        <ChevronDown
          size={13}
          className={`shrink-0 text-tertiary transition-transform duration-150 ${open ? "rotate-180" : ""}`}
          aria-hidden
        />
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="应用模式"
            style={
              pos
                ? {
                    position: "fixed",
                    left: pos.left,
                    width: pos.width,
                    top: pos.top,
                    bottom: pos.bottom,
                  }
                : { position: "fixed", left: EDGE, top: EDGE }
            }
            className="z-50 rounded-lg border border-subtle bg-elevated p-1.5 shadow-md"
          >
            {MODES.map((m) => {
              const active = m === mode;
              return (
                <button
                  key={m}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => {
                    setMode(m);
                    setOpen(false);
                  }}
                  className={`flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-150 ${
                    active ? "bg-primary-50" : "hover:bg-subtle"
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block text-base font-medium ${
                        active ? "text-primary-500" : "text-primary"
                      }`}
                    >
                      {APP_MODE_LABEL[m]}
                    </span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-secondary">
                      {APP_MODE_DESC[m]}
                    </span>
                  </span>
                  <span className="mt-0.5 flex w-4 shrink-0 justify-end">
                    {active && (
                      <Check size={14} className="text-primary-500" aria-hidden />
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
