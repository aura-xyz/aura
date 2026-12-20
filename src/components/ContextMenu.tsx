import { useEffect, useRef } from "react";

export interface MenuItem {
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
}

interface Props {
  state: MenuState | null;
  onClose: () => void;
}

const MENU_WIDTH = 168;
const ITEM_HEIGHT = 32;
const EDGE_PAD = 8;

/**
 * 自绘桌面右键菜单（替代 WebView 原生菜单）。
 *
 * 圆角 12 + bg-elevated + shadow-md，菜单项 32px；禁用项保留占位
 * （剪切/复制在没有选区时灰掉），点击外部或 Esc 关闭。
 */
export default function ContextMenu({ state, onClose }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!state) return;
    function onDown(e: MouseEvent) {
      if (!ref.current?.contains(e.target as Node)) onClose();
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [state, onClose]);

  if (!state) return null;

  const menuHeight = state.items.length * ITEM_HEIGHT + EDGE_PAD * 2 + 8;
  const left = Math.max(
    EDGE_PAD,
    Math.min(state.x, window.innerWidth - MENU_WIDTH - EDGE_PAD),
  );
  const top = Math.max(
    EDGE_PAD,
    Math.min(state.y, window.innerHeight - menuHeight - EDGE_PAD),
  );

  return (
    <div
      ref={ref}
      role="menu"
      style={{ left, top }}
      className="fixed z-50 min-w-[168px] overflow-hidden rounded-lg border border-subtle bg-elevated p-1 shadow-md"
    >
      {state.items.map((item) => (
        <button
          key={item.label}
          type="button"
          role="menuitem"
          disabled={item.disabled}
          onClick={() => {
            if (item.disabled) return;
            item.onClick();
            onClose();
          }}
          className={`flex h-8 w-full items-center rounded-md px-2.5 text-left text-sm transition-colors duration-150 disabled:pointer-events-none disabled:opacity-40 ${
            item.danger
              ? "text-danger hover:bg-danger-bg"
              : "text-primary hover:bg-subtle"
          }`}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}
