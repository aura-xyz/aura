import type { ReactNode } from "react";
import type { CommandItem } from "../lib/commandItems";
import MenuPopup, {
  COMMAND_LISTBOX_ID,
  listboxOptionId,
} from "./MenuPopup";

/**
 * 统一的鼠标可点命令面板（v0.9.0 精修）。
 *
 * 键盘上下/回车由输入框统一处理；这里只负责展示与鼠标交互。
 * 键盘 activeIndex 与鼠标 hover 共用同一套高亮样式（primary-50），
 * 列表项 36px 高，命令名用等宽字体，说明单行截断。
 */
export default function CommandMenu({
  title,
  items,
  activeIndex,
  onHover,
  onPick,
  header,
  hint,
  emptyText,
}: {
  title: string;
  items: CommandItem[];
  activeIndex: number;
  onHover: (index: number) => void;
  onPick: (item: CommandItem) => void;
  header?: ReactNode;
  hint?: string;
  /** 空面板的说明：模型/技能这类数据源为空时不能只说「没有匹配的命令」 */
  emptyText?: string;
}) {
  return (
    <MenuPopup
      id={COMMAND_LISTBOX_ID}
      activeDescendant={listboxOptionId(COMMAND_LISTBOX_ID, activeIndex)}
      label={title}
      header={
        <>
          <div className="-mx-1.5 -mt-1.5 mb-1 border-b border-subtle px-3 py-2 text-xs font-semibold text-secondary">
            {title}
          </div>
          {header}
        </>
      }
    >
      {items.map((item, i) => {
        const active = i === activeIndex;
        return (
          <button
            key={item.id}
            id={listboxOptionId(COMMAND_LISTBOX_ID, i)}
            type="button"
            role="option"
            aria-selected={active}
            onMouseEnter={() => onHover(i)}
            onClick={() => onPick(item)}
            className={`relative flex h-9 w-full items-center gap-2 rounded-md px-2.5 text-left transition-colors duration-150 ${
              active ? "bg-primary-50" : "hover:bg-primary-50"
            }`}
          >
            {active && (
              <span
                aria-hidden
                className="absolute left-0 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-full bg-primary-500"
              />
            )}
            <span className="flex h-6 w-6 shrink-0 items-center justify-center">
              {item.icon && (
                <item.icon
                  size={14}
                  aria-hidden
                  className={`shrink-0 ${
                    active ? "text-primary-500" : "text-secondary"
                  }`}
                />
              )}
            </span>
            <span
              className={`shrink-0 text-base font-medium text-primary ${
                item.label.startsWith("/") ? "font-mono" : ""
              }`}
            >
              {item.label}
            </span>
            {item.detail && (
              <span className="min-w-0 flex-1 truncate text-xs text-secondary">
                {item.detail}
              </span>
            )}
          </button>
        );
      })}
      {items.length === 0 && !header && (
        <p className="px-2.5 py-2 text-xs text-tertiary">
          {emptyText ?? "没有匹配的命令"}
        </p>
      )}
      {hint && (
        <div className="-mx-1.5 mt-1 border-t border-subtle px-3 py-1.5 text-xs text-tertiary">
          {hint}
        </div>
      )}
    </MenuPopup>
  );
}
