/**
 * 会话侧栏骨架：品牌头 + 新建 + 列表。
 *
 * 只有「会话」一个维度。Code 版的侧栏按工作区分组、带 Git 状态与
 * 文件树页签，那是应用层结构；Work 版不继承任何一层。
 */
import { MessageSquarePlus, Settings } from "lucide-react";
import type { Conversation } from "./chatTypes";

export default function ChatSidebar({
  conversations,
  activeId,
  onSelect,
  onNew,
  onSettings,
  title = "Aura",
  logo = "/logo.png",
  badge,
  badgeAlt = "",
}: {
  conversations: Conversation[];
  activeId?: string;
  onSelect: (id: string) => void;
  onNew: () => void;
  onSettings?: () => void;
  /** 品牌文本，默认 Aura；版本标识由 badge 承担，不要写进这里 */
  title?: string;
  logo?: string;
  /** 版本专属字标（如 /logo-work.png），排在标题右侧 */
  badge?: string;
  badgeAlt?: string;
}) {
  return (
    <aside className="m-2 flex w-60 shrink-0 flex-col overflow-hidden rounded-card border border-line bg-surface shadow-sm">
      <div className="flex items-center gap-2 px-3 py-2.5">
        <img src={logo} alt={title} draggable={false} className="h-5 w-5" />
        <span className="text-sm font-medium">{title}</span>
        {badge && (
          <img src={badge} alt={badgeAlt} draggable={false} className="h-5 w-10 select-none object-contain opacity-90" />
        )}
        <button
          type="button"
          aria-label="新建对话"
          onClick={onNew}
          className="ml-auto grid h-7 w-7 place-items-center rounded-tag text-subtle transition-colors hover:bg-bubble hover:text-foreground"
        >
          <MessageSquarePlus size={16} />
        </button>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1" aria-label="会话列表">
        {conversations.length === 0 && (
          <p className="px-2 py-6 text-center text-xs text-subtle">还没有对话</p>
        )}
        <ul className="flex flex-col gap-0.5">
          {conversations.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => onSelect(c.id)}
                aria-current={c.id === activeId ? "true" : undefined}
                className={`w-full rounded-tag px-2.5 py-1.5 text-left text-xs transition-colors ${
                  c.id === activeId
                    ? "bg-bubble-user text-foreground"
                    : "text-subtle hover:bg-bubble hover:text-foreground"
                }`}
              >
                <span className="block truncate">{c.title}</span>
                {c.when && <span className="mt-0.5 block text-[10px] text-subtle">{c.when}</span>}
              </button>
            </li>
          ))}
        </ul>
      </nav>

      {onSettings && (
        <div className="border-t border-line px-1.5 py-1.5">
          <button
            type="button"
            onClick={onSettings}
            className="flex w-full items-center gap-2 rounded-tag px-2.5 py-1.5 text-xs text-subtle transition-colors hover:bg-bubble hover:text-foreground"
          >
            <Settings size={14} />
            设置
          </button>
        </div>
      )}
    </aside>
  );
}
