/**
 * Aura Work 的界面骨架：侧栏 + 对话。
 *
 * 刻意只有「会话 / 消息 / 输入」三件事——工作区、路径白名单、Git、
 * 终端、代码 Diff 都属于 Code 版的执行面，Work 不继承其中任何一项。
 * 数据是假数据，目的是把双端共用的 @aura/ui-core 跑通。
 */
import { useEffect, useRef, useState } from "react";
import { ChatInput, ChatSidebar, MessageBubble, TitleBar } from "@aura/ui-core";
import type { ChatMessage, Conversation } from "@aura/ui-core";

const CONVERSATIONS: Conversation[] = [
  { id: "c1", title: "整理季度会议纪要", when: "刚刚" },
  { id: "c2", title: "把这份合同要点列出来", when: "昨天" },
  { id: "c3", title: "周报润色", when: "周二" },
];

const SEED: Record<string, ChatMessage[]> = {
  c1: [
    {
      id: "m1",
      role: "user",
      content: "帮我把下面这段会议记录整理成 3 条结论和 2 个待办。\n\n（粘贴的会议记录……）",
      time: "10:12",
    },
    {
      id: "m2",
      role: "assistant",
      content: [
        "**三条结论**",
        "",
        "1. 本季度目标整体按计划推进，只有交付验收延后一周。",
        "2. 需要把客户反馈纳入下一轮迭代的优先级评估。",
        "3. 预算审批已通过，可以在下月启动采购。",
        "",
        "**两个待办**",
        "",
        "- [ ] 与交付组确认延后的具体影响面",
        "- [ ] 整理客户反馈清单，按影响范围排序",
      ].join("\n"),
      time: "10:12",
    },
  ],
  c2: [],
  c3: [],
};

export default function App() {
  const [conversations, setConversations] = useState(CONVERSATIONS);
  const [activeId, setActiveId] = useState(CONVERSATIONS[0]!.id);
  const [messages, setMessages] = useState<Record<string, ChatMessage[]>>(SEED);
  const listRef = useRef<HTMLDivElement>(null);

  const active = messages[activeId] ?? [];

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [active.length]);

  function send(text: string) {
    const now = new Date();
    const time = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const userMsg: ChatMessage = { id: `u-${now.getTime()}`, role: "user", content: text, time };
    const reply: ChatMessage = {
      id: `a-${now.getTime()}`,
      role: "assistant",
      content: "（示例回复）我收到啦。接入模型后，这里会流式展示真实回答。",
      time,
    };
    setMessages((prev) => ({ ...prev, [activeId]: [...(prev[activeId] ?? []), userMsg, reply] }));
  }

  function createConversation() {
    const id = `c-${Date.now()}`;
    setConversations((prev) => [{ id, title: "新对话", when: "刚刚" }, ...prev]);
    setMessages((prev) => ({ ...prev, [id]: [] }));
    setActiveId(id);
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-surface-sunken text-foreground">
      <TitleBar />
      <div className="flex min-h-0 flex-1">
        <ChatSidebar
          conversations={conversations}
          activeId={activeId}
          onSelect={setActiveId}
          onNew={createConversation}
          badge="/logo-work.png"
          badgeAlt="Aura Work"
        />
        <main className="m-2 ml-0 flex min-w-0 flex-1 flex-col overflow-hidden rounded-card border border-line bg-surface shadow-sm">
          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-5">
            {active.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                <p className="text-sm font-medium">今天想做点什么？</p>
                <p className="max-w-sm text-xs text-subtle">
                  把文档、表格或一段文字发过来，我来帮你整理、改写与总结。
                </p>
              </div>
            ) : (
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
                {active.map((m) => (
                  <MessageBubble key={m.id} message={m} />
                ))}
              </div>
            )}
          </div>
          <div className="border-t border-line px-4 py-3">
            <div className="mx-auto w-full max-w-3xl">
              <ChatInput onSend={send} placeholder="输入消息，Enter 发送，Shift+Enter 换行" />
              <p className="mt-1.5 text-center text-[10px] text-subtle">
                示例界面：数据为本地假数据，不联网、不读写文件。
              </p>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}
