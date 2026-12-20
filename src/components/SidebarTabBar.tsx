/**
 * 右栏标签轨道（v0.9.0）。
 *
 * 外壳的 40px 轨道：激活态 2px primary-500 下划线、开始页固定首位、
 * 「+」菜单按应用模式过滤、标签多时提供溢出下拉、支持双击/右键重命名。
 * ARIA tabs 交互（方向键循环 / Home / End / 中键关闭）保持不变。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronDown,
  FileText,
  Folder,
  Gauge,
  Globe,
  LayoutGrid,
  ListTodo,
  NotebookPen,
  Plus,
  Terminal as TerminalIcon,
  X,
  type LucideIcon,
} from "lucide-react";
import AnchoredMenu from "./AnchoredMenu";
import ContextMenu, { type MenuState } from "./ContextMenu";
import type { AppMode } from "../lib/appMode";
import type { SidebarTab, SidebarTabKind } from "../lib/sidebarTabs";

const KIND_ICONS: Record<SidebarTabKind, LucideIcon> = {
  start: LayoutGrid,
  files: Folder,
  web: Globe,
  terminal: TerminalIcon,
  todo: ListTodo,
  usage: Gauge,
  docs: FileText,
  research: NotebookPen,
};

const NEWABLE_BY_MODE: Record<
  AppMode,
  { kind: SidebarTabKind; label: string }[]
> = {
  code: [
    { kind: "terminal", label: "终端" },
    { kind: "files", label: "工作区文件" },
    { kind: "web", label: "浏览器" },
    { kind: "todo", label: "任务清单" },
    { kind: "usage", label: "用量统计" },
  ],
  work: [
    { kind: "docs", label: "文档 / 产物" },
    { kind: "research", label: "网页研究" },
    { kind: "todo", label: "任务清单" },
    { kind: "web", label: "浏览器" },
    { kind: "files", label: "工作区文件" },
  ],
};

interface Props {
  tabs: SidebarTab[];
  activeId: string;
  appMode?: AppMode;
  /** 至少保留一个标签时为 false */
  canClose: (tabId: string) => boolean;
  onActivate: (tabId: string) => void;
  onClose: (tabId: string) => void;
  onNew: (kind: SidebarTabKind) => void;
  onRename?: (tabId: string, title: string) => void;
  /** 标签栏右侧的附加控件（全屏 / 关闭面板） */
  trailing?: ReactNode;
}

export function SidebarTabBar({
  tabs,
  activeId,
  appMode = "code",
  canClose,
  onActivate,
  onClose,
  onNew,
  onRename,
  trailing,
}: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const [tabMenu, setTabMenu] = useState<MenuState | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const addAnchor = useRef<HTMLButtonElement>(null);
  const overflowAnchor = useRef<HTMLButtonElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);

  // 溢出检测：标签条超宽时显示下拉，避免尾部标签被裁掉却无入口
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const update = () => setOverflowing(el.scrollWidth > el.clientWidth + 1);
    update();
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [tabs.length]);

  function moveFocus(key: string, current: string): string | undefined {
    if (tabs.length === 0) return undefined;
    const index = tabs.findIndex((tab) => tab.id === current);
    const at = index < 0 ? 0 : index;
    switch (key) {
      case "ArrowLeft":
        return tabs[(at - 1 + tabs.length) % tabs.length].id;
      case "ArrowRight":
        return tabs[(at + 1) % tabs.length].id;
      case "Home":
        return tabs[0].id;
      case "End":
        return tabs[tabs.length - 1].id;
      default:
        return undefined;
    }
  }

  function focusTab(tabId: string) {
    const el = stripRef.current?.querySelector<HTMLElement>(
      `[data-tab-id="${tabId}"]`,
    );
    el?.focus();
  }

  function beginRename(tab: SidebarTab) {
    if (!onRename) return;
    setDraft(tab.title);
    setEditingId(tab.id);
  }

  function commitRename() {
    if (editingId) onRename?.(editingId, draft);
    setEditingId(null);
  }

  const newables = NEWABLE_BY_MODE[appMode];

  return (
    <div className="flex h-10 shrink-0 items-center gap-1 border-b border-subtle bg-sidebar px-1.5">
      <div
        ref={stripRef}
        role="tablist"
        aria-label="侧栏标签"
        className="scrollbar-hidden flex h-full min-w-0 flex-1 items-center gap-0.5 overflow-x-auto"
      >
        {tabs.map((tab) => {
          const Icon = KIND_ICONS[tab.kind] ?? LayoutGrid;
          const active = tab.id === activeId;
          const closable = canClose(tab.id);
          const editing = editingId === tab.id;
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={active ? 0 : -1}
              aria-selected={active}
              data-tab-id={tab.id}
              title={tab.title}
              onClick={() => onActivate(tab.id)}
              onDoubleClick={() => beginRename(tab)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                setTabMenu({
                  x: e.clientX,
                  y: e.clientY,
                  items: [
                    ...(onRename
                      ? [{ label: "重命名", onClick: () => beginRename(tab) }]
                      : []),
                    ...(closable
                      ? [{ label: "关闭此标签", onClick: () => onClose(tab.id) }]
                      : []),
                    {
                      label: "关闭其它标签",
                      onClick: () => {
                        for (const other of tabs) {
                          if (other.id !== tab.id && canClose(other.id)) {
                            onClose(other.id);
                          }
                        }
                      },
                    },
                    {
                      label: "关闭全部标签",
                      danger: true,
                      onClick: () => {
                        for (const other of tabs) {
                          if (canClose(other.id)) onClose(other.id);
                        }
                      },
                    },
                    {
                      label: "复制标题",
                      onClick: () => {
                        void navigator.clipboard?.writeText(tab.title).catch(() => {});
                      },
                    },
                  ],
                });
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                const next = moveFocus(e.key, tab.id);
                if (next !== undefined) {
                  e.preventDefault();
                  focusTab(next);
                  return;
                }
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onActivate(tab.id);
                }
                if (e.key === "F2") {
                  e.preventDefault();
                  beginRename(tab);
                }
              }}
              onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                if (closable && e.buttons === 0) onClose(tab.id);
              }}
              className={`group relative flex h-full shrink-0 cursor-pointer items-center gap-1.5 border-b-2 px-2 text-sm font-medium transition-colors ${
                active
                  ? "border-primary-500 text-primary"
                  : "border-transparent text-secondary hover:text-primary"
              }`}
            >
              <Icon
                size={14}
                aria-hidden
                className={`shrink-0 ${active ? "text-primary-500" : "text-tertiary"}`}
              />
              {editing ? (
                <input
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  onBlur={commitRename}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (e.key === "Enter") commitRename();
                    if (e.key === "Escape") setEditingId(null);
                  }}
                  aria-label="重命名标签"
                  className="h-6 w-24 min-w-0 rounded-sm border border-primary-500/45 bg-elevated px-1.5 text-sm text-primary outline-none"
                />
              ) : (
                <span className="max-w-[9rem] truncate">{tab.title}</span>
              )}
              {closable && !editing && (
                <button
                  type="button"
                  aria-label={`关闭 ${tab.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose(tab.id);
                  }}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-tertiary opacity-0 transition-opacity hover:bg-subtle hover:text-primary group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <X size={12} aria-hidden />
                </button>
              )}
            </div>
          );
        })}
      </div>

      {overflowing && (
        <button
          type="button"
          ref={overflowAnchor}
          aria-label="全部标签"
          aria-haspopup="menu"
          aria-expanded={overflowOpen}
          onClick={() => setOverflowOpen((v) => !v)}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
        >
          <ChevronDown size={14} aria-hidden />
        </button>
      )}

      <button
        type="button"
        ref={addAnchor}
        aria-label="新建标签"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((v) => !v)}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-secondary transition-colors hover:bg-subtle hover:text-primary"
      >
        <Plus size={14} aria-hidden />
      </button>

      {trailing}

      <AnchoredMenu
        open={menuOpen}
        anchorRef={addAnchor}
        onClose={() => setMenuOpen(false)}
      >
        {newables.map((item) => (
          <button
            key={item.kind}
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onNew(item.kind);
            }}
            className="flex w-full items-center px-3 py-1.5 text-left text-sm text-primary transition-colors hover:bg-subtle"
          >
            {item.label}
          </button>
        ))}
      </AnchoredMenu>

      <AnchoredMenu
        open={overflowOpen}
        anchorRef={overflowAnchor}
        onClose={() => setOverflowOpen(false)}
      >
        {tabs.map((tab) => {
          const Icon = KIND_ICONS[tab.kind] ?? LayoutGrid;
          return (
            <button
              key={tab.id}
              type="button"
              role="menuitemradio"
              aria-checked={tab.id === activeId}
              onClick={() => {
                onActivate(tab.id);
                setOverflowOpen(false);
              }}
              className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors hover:bg-subtle ${
                tab.id === activeId ? "text-primary-500" : "text-primary"
              }`}
            >
              <Icon size={13} aria-hidden className="shrink-0" />
              <span className="min-w-0 flex-1 truncate">{tab.title}</span>
            </button>
          );
        })}
      </AnchoredMenu>

      <ContextMenu state={tabMenu} onClose={() => setTabMenu(null)} />
    </div>
  );
}

export default SidebarTabBar;
