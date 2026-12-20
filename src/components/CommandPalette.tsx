/**
 * 全局命令面板（v0.9.0 精修，Ctrl+K）。
 *
 * 宽 660 限高 70vh、radius-xl + shadow-lg；左侧固定 24px 编号槽与 24px
 * 图标槽，标题 14px/500，右侧只放单行快捷键或描述；分组标题 sticky。
 * 选中态 primary-50 + 左侧 2px 主色条，键盘与 hover 一致。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Search } from "lucide-react";
import {
  filterCommandItems,
  groupCommandItems,
  GROUP_LABEL,
  type CommandItem,
} from "../lib/commandItems";
import { loadFrecency, rankByFrecency, topRecentIds } from "../lib/frecency";
import { useOverlay } from "../hooks/useOverlay";
import { APP_MODE_SUFFIX, type AppMode } from "../lib/appMode";

/** 数字键直达的条数上限。 */
const DIGIT_LIMIT = 9;

export default function CommandPalette({
  items,
  appMode,
  onQueryChange,
  onPick,
  onClose,
  loading,
}: {
  items: CommandItem[];
  /** 当前应用模式：底部提示与命令项高亮用 */
  appMode?: AppMode;
  /** 查询变化时由 App 去查文件（会话与技能在 App 侧已备好） */
  onQueryChange?: (query: string) => void;
  onPick: (item: CommandItem) => void;
  onClose: () => void;
  /** 远端查询进行中（文件/会话） */
  loading?: boolean;
}) {
  // 组件只在打开时挂载，故 open 恒为 true；Esc 由全局浮层栈统一关最上层
  useOverlay("command-palette", true, onClose);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [fade, setFade] = useState({ top: false, bottom: false });
  const listRef = useRef<HTMLDivElement>(null);

  const filtered = useMemo(
    () => filterCommandItems(items, query),
    [items, query],
  );
  // 最近使用只在空查询时生效：一旦开始搜索，位置应当由匹配度决定。
  // 排序限定在组内，避免把会话项排进动作组里。
  const [frecency] = useState(() => loadFrecency());
  const recentIds = useMemo(
    () => (query ? new Set<string>() : topRecentIds(frecency, Date.now())),
    [frecency, query],
  );
  const groups = useMemo(() => {
    const grouped = groupCommandItems(filtered);
    if (query) return grouped;
    const now = Date.now();
    return grouped.map((g) => ({
      ...g,
      items: rankByFrecency(g.items, frecency, now),
    }));
  }, [filtered, frecency, query]);

  const updateFade = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setFade((prev) =>
      prev.top === top && prev.bottom === bottom ? prev : { top, bottom },
    );
  }, []);

  // 结果集变化（打字、异步文件回来）后把高亮拉回第一条，
  // 否则回车会选中一个用户没看过的位置。
  useEffect(() => {
    setIndex(0);
  }, [query]);

  useEffect(() => {
    if (index > filtered.length - 1) setIndex(0);
  }, [filtered.length, index]);

  useEffect(() => {
    updateFade();
  }, [filtered.length, updateFade]);

  function changeQuery(value: string) {
    setQuery(value);
    onQueryChange?.(value);
  }

  function pickActive() {
    const item = filtered[index] ?? filtered[0];
    if (item) onPick(item);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => (filtered.length === 0 ? 0 : (i + 1) % filtered.length));
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) =>
        filtered.length === 0 ? 0 : (i - 1 + filtered.length) % filtered.length,
      );
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      pickActive();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
      return;
    }
    // 数字键直达：只在查询为空时生效，否则会和正常输入抢字符。
    if (!query && /^[1-9]$/.test(e.key)) {
      const i = Number(e.key) - 1;
      const item = filtered[i];
      if (item) {
        e.preventDefault();
        onPick(item);
      }
    }
  }

  // 让高亮项始终在可视区内
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      '[data-active="true"]',
    );
    // jsdom 没有 scrollIntoView，可选调用避免单测直接炸
    el?.scrollIntoView?.({ block: "nearest" });
  }, [index]);

  // 扁平序号 → 在分组渲染里显示 1–9
  let flat = -1;

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-overlay p-6 pt-24"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        className="flex max-h-[70vh] w-full max-w-[660px] flex-col overflow-hidden rounded-xl border border-subtle bg-elevated shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-subtle px-4 py-3">
          <Search size={15} className="shrink-0 text-secondary" />
          <input
            autoFocus
            spellCheck={false}
            autoCorrect="off"
            autoComplete="off"
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="搜索命令、会话、技能与文件…"
            aria-label="搜索命令、会话、技能与文件"
            className="min-w-0 flex-1 bg-transparent text-md text-primary outline-none placeholder:text-secondary"
          />
          {loading && (
            <span className="shrink-0 text-xs text-secondary">查询中…</span>
          )}
        </div>

        <div className="relative min-h-0 flex-1">
          <div
            ref={listRef}
            onScroll={updateFade}
            className="h-full overflow-y-auto overscroll-contain py-1"
          >
            {filtered.length === 0 && !loading && (
              <p className="px-4 py-8 text-center text-sm text-secondary">
                没有匹配的结果
              </p>
            )}
            {groups.map((group, gi) => (
              <section
                key={group.group}
                className={gi > 0 ? "border-t border-subtle" : undefined}
              >
                <p className="sticky top-0 z-10 bg-elevated px-4 pb-1 pt-2 text-xs font-semibold text-secondary">
                  {GROUP_LABEL[group.group]}
                </p>
                {group.items.map((item) => {
                  flat += 1;
                  const i = flat;
                  const active = i === index;
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-active={active}
                      aria-selected={active}
                      onMouseEnter={() => setIndex(i)}
                      onClick={() => onPick(item)}
                      className={`relative flex w-full items-center gap-2 px-4 py-2 text-left transition-colors duration-150 ${
                        active ? "bg-primary-50" : "hover:bg-primary-50"
                      }`}
                    >
                      {active && (
                        <span
                          aria-hidden
                          className="absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-full bg-primary-500"
                        />
                      )}
                      {/* 固定编号槽 24px：不足 9 项 / 有查询时留空，但不影响图标对齐 */}
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                        {i < DIGIT_LIMIT && !query ? (
                          <kbd className="flex h-5 min-w-5 items-center justify-center rounded-sm border border-subtle bg-subtle px-1 font-mono text-xs leading-none text-secondary">
                            {i + 1}
                          </kbd>
                        ) : null}
                      </span>
                      {/* 固定图标槽 24px：所有分组的图标都落在同一 x */}
                      <span
                        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md ${
                          item.group === "session" ? "bg-bubble" : ""
                        }`}
                      >
                        {Icon && (
                          <Icon
                            size={14}
                            strokeWidth={
                              item.group === "session" ? 1.5 : undefined
                            }
                            className="shrink-0 text-secondary"
                          />
                        )}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-base font-medium text-primary">
                        {item.label}
                        {recentIds.has(item.id) && (
                          <span className="ml-1.5 inline-flex align-middle rounded-full bg-primary-50 px-1.5 py-0.5 text-xs font-medium leading-none text-primary-500">
                            最近
                          </span>
                        )}
                      </span>
                      {item.detail && (
                        <span
                          title={item.detail}
                          className="ml-3 max-w-[45%] shrink-0 truncate text-right text-xs text-secondary"
                        >
                          {item.detail}
                        </span>
                      )}
                    </button>
                  );
                })}
              </section>
            ))}
          </div>
          {fade.top && (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-0 h-4 bg-gradient-to-b from-elevated to-transparent"
            />
          )}
          {fade.bottom && (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-elevated to-transparent"
            />
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-subtle px-4 py-2 text-xs text-secondary">
          <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
          <span>
            {appMode ? `${APP_MODE_SUFFIX[appMode]} 模式 · ` : ""}1–9 直达
          </span>
        </div>
      </div>
    </div>
  );
}
